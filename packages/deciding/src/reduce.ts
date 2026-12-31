/**
 * §9 — the log is the state, and this is the fold over it. §6 rule 1 — every
 * transition is caused by an event in the log.
 *
 * `reduce` is total, deterministic and pure: same `(state, event)`, same
 * answer, always — no clock, no randomness, no I/O, and lint enforces it.
 * `EMPTY_RUN_STATE` is the one `RunState` constructor. Each event kind has
 * its own handler under `reduce/`, and `FOLDS` is the table that binds them.
 *
 * It sits beside `event.ts` rather than inside it because the union, the state
 * shape and the fold are three things to read and only the third moves when a
 * member's projection does. Everything here is re-exported from `event.ts`, so
 * nothing that folds a log changes an import.
 *
 * **The import cycle with `event.ts` is deliberate, and it is what keeps every
 * import in the repo unchanged.** This file reads `RECENT_LIMIT` and
 * `queueView` from `event.ts`, and `event.ts` reads `reduce` and
 * `EMPTY_RUN_STATE` back. It is safe for one reason and nothing enforces it:
 * **nothing here reads an imported value at module scope.** Every read of one
 * is inside a function body, and `EMPTY_WORLD` — the only top-level initialiser
 * in the file — depends on nothing.
 *
 * A top-level `const` computed from one of them would break that, and it would
 * break it quietly. `RECENT_LIMIT` is the binding to watch — it is a `const`,
 * so under plain ESM it is in the temporal dead zone while this module
 * evaluates first and reading it throws. `queueView` is a hoisted `function`
 * and is callable throughout, which makes it the more tempting mistake and the
 * one that teaches the wrong lesson. **The bundle will not tell you either
 * way**: esbuild flattens both modules into one scope and lowers a module-level
 * `const` to `var`, which erases the dead zone, so a `dist/` that runs proves
 * nothing about the source. Compute at call time, or take the value as an
 * argument.
 *
 * The handlers under `reduce/` join the same cycle, under the same rule. The
 * one module-scope read is `FOLDS` itself, and it reads only handler
 * functions, which are hoisted `function` declarations for that reason: a
 * handler written as a `const` arrow would be in the dead zone whenever the
 * cycle is entered from `event.ts`.
 */

import { calibrateFrom } from './calibrate.js'
import type { WorldEvidence } from './commitment.js'
import { preconditionMet } from './commitment.js'
import type { Event, RunSeed, RunState } from './event.js'
import { RECENT_LIMIT, queueView } from './event.js'
import type { Instant } from './primitives.js'
import { preconditionsOf } from './queue.js'
import type { Fold } from './reduce/fold.js'
import { FOLDS } from './reduce/folds.js'
import { askForgotten, queueEmptyVoid } from './reduce/helpers.js'
import { laneEnded } from './run-budget.js'
import { DEFAULT_WEEK_PLAN } from './week.js'

const EMPTY_WORLD: WorldEvidence = { finished: [], paths: [], signals: [] }

export function EMPTY_RUN_STATE(seed: RunSeed): RunState {
  return {
    runId: null,
    lane: null,
    title: '',
    phase: 'idle',
    zone: seed.zone,
    rate: seed.rate,
    seedRate: seed.rate,
    calibration: calibrateFrom([], seed.rate),
    samples: [],
    ceiling: seed.ceiling,
    deadline: seed.deadline,
    concurrency: seed.concurrency,
    taskKind: seed.taskKind,
    pools: seed.pools,
    poolReadings: {},
    taskAgents: seed.taskAgents,
    reviewTiers: seed.reviewTiers,
    refill: seed.refill,
    idleSpan: seed.idleSpan,
    recapWait: seed.recapWait,
    queue: [],
    owed: [],
    started: [],
    firstStarts: [],
    running: [],
    runnerWaits: [],
    poolStats: [],
    sentinels: [],
    signals: [],
    spend: [],
    install: seed.install ?? null,
    usage: [],
    readings: [],
    windowHigh: null,
    windowReset: null,
    week: null,
    weekAtStart: null,
    weekPlan: seed.week ?? DEFAULT_WEEK_PLAN,
    /**
     * The night when nothing says otherwise. `seedFrom` always says, from the
     * lane's own hours; this default is for a seed built by hand, and the night
     * is the lane the model is written for.
     */
    weekRole: seed.weekRole ?? 'night',
    weekReads: [],
    daysOver: [],
    // A lane setting carries no line, so a run starts with the full lift or none.
    weekOverride: seed.weekOverride ?? false, weekOverridePct: null,
    endsWith: seed.endsWith ?? null, endingBudgetReached: false,
    world: EMPTY_WORLD,
    holdUntil: null,
    nothingFits: null,
    fault: null,
    faults: [],
    claims: 0,
    claimedAt: null,
    startedAt: null,
    overran: null,
    stopped: null,
    grounded: null,
    adopted: [],
    refusedRows: [],
    unreadFiles: [],
    heldRows: [],
    ignoredEdits: [],
    escalation: null,
    openDecisions: [],
    recent: [],
    unsignedCommits: [],
    droppedTail: false,
    sleptThrough: null,
    undelivered: [],
    asked: {},
    abandoned: [],
    resumed: [],
    nudged: [],
    limited: [],
    locks: [],
    settled: null,
    recap: null,
    ambiguities: [],
    routing: [],
  }
}

/* ------------------------------------------------------------ the fold -- */

/**
 * The rows a `precondition-expired` ask can be about: still pending, not yet
 * started, and holding a precondition the world has not met. Sorted, so two
 * readings compare as strings.
 *
 * `at` is the event being folded, and both sides of the comparison read at the
 * same instant. So a `signal` with `withinMs` changes the set only when a new
 * reading changes its answer, never because the old one aged between two
 * unrelated events — the fold has no clock, and aging is the clock's.
 */
const waitingOnTheWorld = (state: RunState, at: Instant): string =>
  queueView(state)
    .flatMap((q) =>
      q.kind === 'pending' &&
      !state.started.includes(q.task.id) &&
      preconditionsOf(q.task).some((p) => !preconditionMet(p, state.world, at))
        ? [String(q.task.id)]
        : [],
    )
    .sort()
    .join('\n')

/**
 * **A `precondition-expired` ask is about a set of rows, and it is void when
 * that set changes.** `decide` puts it through `askAgain`, so once it has
 * landed it is not put again — which is right while the same rows wait on the
 * same world, and wrong once a row joins, leaves, starts, or has its marker
 * arrive. Any event can do that (`queue.loaded`, an applied `queue.edited`,
 * `source.emitted`, `task.started`), so the check sits around the whole fold
 * rather than in one arm.
 *
 * It compares rows *waiting on the world*, not rows *expired*: expiry reads
 * the clock and the fold has none. With the queue and the world held still, a
 * row only expires later as the clock runs, so a second row crossing the line
 * after the first ask landed is not asked about until something else moves.
 *
 * Before 24 September the ask went out ungated, once a tick — about 240
 * whole-context turns an hour on a refilling lane with a free seat — and an
 * answer did not stop it.
 */
export function reduce(state: RunState, event: Event): RunState {
  if (event.kind === 'progress.seen' && event.outputAt !== undefined) {
    // Both observations used to reach the fold in order. In particular, a
    // budget may cross its line at the first instant before a reading expires.
    const { outputAt, ...output } = event
    const progress = reduce(state, { ...output, at: outputAt })
    return reduce(progress, {
      id: event.id, at: event.at, kind: 'signal.seen', task: event.task,
      signal: { kind: 'pane-painted', at: event.at },
    })
  }
  const folded = lastRowOut(state, foldOne(state, event))
  // Measure at the recorded time so replay remembers a crossing even after the reading expires.
  const next = !folded.endingBudgetReached && event.kind !== 'run.ended' &&
    folded.phase !== 'idle' && state.phase !== 'reporting' && laneEnded(folded, event.at)
    ? { ...folded, endingBudgetReached: true }
    : folded
  if (next.asked['precondition-expired'] === undefined) return next
  return waitingOnTheWorld(state, event.at) === waitingOnTheWorld(next, event.at)
    ? next
    : { ...next, asked: askForgotten(next.asked, 'precondition-expired') }
}

/**
 * **A `queue-empty` answer given while a row ran is void once nothing runs.**
 *
 * On 29 September the desk answered at 1:09 PM, with `plan-tonights-queue`
 * still running, and the row finished at 1:20. The answer was about a run with
 * work in hand. So the event that leaves nothing running drops the answer and
 * its ask, and a refilling lane asks once more about the run as it now stands.
 *
 * Only an answered ask is dropped. One still waiting keeps waiting, and the
 * answer that arrives after the last row finished is read as the answer:
 * asking again then would put one question twice for one reply.
 * Around the whole fold for `precondition-expired`'s reason: several events
 * can empty `running`.
 */
function lastRowOut(before: RunState, next: RunState): RunState {
  if (before.running.length === 0 || next.running.length > 0) return next
  if (next.asked['queue-empty']?.answeredAt === undefined) return next
  return { ...next, ...queueEmptyVoid(next) }
}

/**
 * The state before the event, with the event kept in `recent`, handed to the
 * one handler for its kind.
 */
function foldOne(state: RunState, event: Event): RunState {
  // A shared wait reading still represents each observation for the loop's
  // tail-gap check and for the age of other events in the recent window.
  const copies = event.kind === 'runner.waits_observed'
    ? Math.min(RECENT_LIMIT, Math.max(1, event.count))
    : 1
  const recent = [...state.recent, ...Array.from({ length: copies }, () => event)].slice(-RECENT_LIMIT)
  const base: RunState = { ...state, recent }
  const fold = FOLDS[event.kind] as Fold<Event['kind']>
  return fold(state, base, event)
}
