/**
 * §4, §6 — *"one function with two arguments, and behind it sits every policy
 * decision the system makes"*.
 *
 * `decide` is total and pure: same `(state, now)`, same answer, always. It
 * cannot read a clock, cannot mint an `EventId` and cannot append anything, so
 * it returns what it decided and the daemon executes it. That is what makes the
 * whole policy a table test, and it is why the 23 August fixture can grade a
 * night that has already happened.
 *
 * **What it returns.** The phase the run should now be in, the commands, and
 * the decisions that produce no command. Today that last set is exactly one
 * thing — §5.9's `run.no_room` — because every other decision is recorded by
 * the daemon when it executes the command that carries it. `phase.entered` in
 * particular is still the daemon's record of having moved; `Decided.phase` is
 * `decide` naming where to move, which is policy and belongs here.
 *
 * This file holds every one of §6's eleven phases.
 *
 * **§6.1 is the rule the last four are written against.** *"'gave up too
 * easily' is how I feel about many of the failures we've endured — your
 * judgement engine could have found a way to keep doing work … but you
 * didn't."* So an unhandled condition is a **handoff to inference, not a
 * stop**: `Degraded` retries on a table rather than stopping, `Escalating` asks
 * for a recovery rather than a report, and `Stuck` is rare, expensive and a
 * defect in the model every time it is reached.
 */

import type { Spend } from './calibrate.js'
import type { FreeRoom } from './commitment.js'
import type { LockHold } from './commitment.js'
import type { When } from './commitment.js'
import {
  freeRoom,
  payingWindow,
  failedReview,
  preconditionMet,
  remainingCommitment,
  runnable,
} from './commitment.js'
import { completionOf, quietOf } from './completion.js'
import { refusalKey } from './no-room.js'
import { recapFactsFor } from './recap.js'
import type {
  Command,
  Escalation,
  EscalationAnswer,
  EventDraft,
  LockHolder,
  NoFitVerdict,
  NothingFits,
  NothingFitsTheCutoff,
  NothingFitsTheRoom,
  Phase,
  RecapKind,
  Refusal,
  RowAsk,
  RowNeeds,
  RunState,
} from './event.js'
import { lastSignalOf, queueView, spendFor } from './event.js'
import type { Fault, FaultKind, FaultReattempt, Recovery } from './fault.js'
import { RECOVERY, nextStep, probeFor, reattemptFor, recoveryFor } from './fault.js'
import type { Headroom } from './headroom.js'
import { freshWindow, justRolled } from './headroom.js'
import { DAILY_SHARE_PCT, dayIndexOf, dayStartAt, weekCapFor, weekResetAt } from './week.js'
import type { WeekReading } from './window.js'
import { WINDOW_SLACK } from './window.js'
import { headroom } from './headroom.js'
import type {
  Dollars,
  Duration,
  Instant,
  PaneId,
  Percent,
  RuleId,
  SpentShare,
  TaskId,
} from './primitives.js'
import {
  NO_DOLLARS,
  addTo,
  duration,
  hours,
  isAfter,
  isBefore,
  mins,
  plusDollars,
  ruleId,
  shortfall,
  since,
  spentShare,
  spentShareOf,
} from './primitives.js'
import type { PromptKind } from './prompt.js'
import type { Origin, Task } from './queue.js'
import { plannedMinutes } from './queue.js'
import type { RunnerFaultName } from './task-agent.js'
import {
  benchedPoolNamedBy,
  blockedModelNamedBy,
  forbiddenModelNamedBy,
  whyModelBlocked,
  isBenched,
  pinnedChainFor,
  pinnedLinksFor,
  poolFor,
  reviewerAbove,
  runnerChainFor,
  servedChainFor,
  unknownWorkKindOf,
  whyLinkCannotRun,
  whyWorkKindForbids,
} from './task-agent.js'
import { isCodexEffortHold } from './codex-effort.js'
import { isMissingFolderHold } from './missing-folder.js'
import { isPaneAgentHold } from './pane-agent.js'
import { selectRoute } from './routing.js'
import type { DispatchRouting } from './routing.js'
import routingTable from './routing-table.json' with { type: 'json' }
import type { PoolsConfig } from './config.js'
import { CLAUDE_POOL } from './config.js'
import { overPoolBudget, poolOverdrawnBy, readingForPool } from './pool-budget.js'
import type { PoolHeldBy } from './pool-reader.js'
import { livenessWriterOf, preconditionsOf } from './queue.js'

/** A path hold that cannot be lifted until the row names its repository. */
export const PATHS_NO_DIRECTORY = 'paths-no-directory'
/** A path hold that cannot be lifted until the row's paths stop containing a newline. */
export const PATHS_NEWLINE = 'paths-newline'
/** A path hold that cannot be lifted until the row's paths stop using brace globs. */
export const PATHS_UNSUPPORTED_GLOB = 'paths-unsupported-glob'
/** Path holds only a change to the queue row lifts; waiting never clears them. */
export const PERMANENT_PATH_HOLDS: readonly string[] = [PATHS_NO_DIRECTORY, PATHS_NEWLINE, PATHS_UNSUPPORTED_GLOB]

/**
 * §4 writes `decide(state, now) → Command[]`; §5.9 asks for an event that is
 * not a command; §6 is a state machine and §5.3's `Command` union names no
 * phase. All three are carried.
 */
export type Decided = {
  readonly phase: Phase
  readonly commands: readonly Command[]
  readonly events: readonly EventDraft[]
}

/** What an arm decided to do, before it says where the run now is. */
type Acts = Omit<Decided, 'phase'>

const NOTHING: Acts = { commands: [], events: [] }

const at = (phase: Phase, acts: Acts = NOTHING): Decided => ({ phase, ...acts })

const wake = (prompt: PromptKind): Command => ({ kind: 'wake', prompt })

const recapAskIsUndelivered = (state: RunState): boolean => {
  const ask = state.asked['build-recap']
  return ask !== undefined && ask.asks > 0 && ask.landed === 0
}

const lastRecapReason = (state: RunState): string => {
  for (let i = state.undelivered.length - 1; i >= 0; i -= 1) {
    const loss = state.undelivered[i]
    if (loss?.prompt === 'build-recap') return loss.why
  }
  return 'the build-recap prompt was not delivered'
}

/** §5.6 — every command records who steered. A refusal is §5.9's rule steering. */
const RESERVATION: RuleId = ruleId('headroom-is-not-room')
const BY_THE_CORE: Origin = { kind: 'core', rule: RESERVATION }

/** §7 row 41 — the first valid answer wins, and the second is recorded as ignored. */
const FIRST_VALID: Origin = { kind: 'core', rule: ruleId('first-valid-answer-wins') }
const UNANSWERED_TIMEOUT_RULE: RuleId = ruleId('unanswered-escalation-timeout')

/**
 * How long a healthy loop may go between two log lines. §7 row 25 compares a
 * wall-clock gap against *the tick interval*; §7 row 28 puts a clock that has
 * moved at more than thirty minutes. The core ships no values (§12.6), so this
 * is the documented default the daemon's configured tick replaces — thirty
 * minutes, the one figure §7 names. The same shape as `headroom`'s ceiling.
 */
export const TICK_INTERVAL: Duration = mins(30)

/** An unanswered recovery prompt may hold a run for at most one tick interval. */
export const UNANSWERED_ESCALATION_TIMEOUT: Duration = mins(30)

export function decide(
  state: RunState,
  now: Instant,
  tick: Duration = TICK_INTERVAL,
  /**
   * §6.1 makes recovery policy **data**, and §12.6 makes that data config:
   * *"a 3am escalation may widen a retry budget; it may not change how retries
   * work."* Without this seat the field validated, migrated, and was ignored —
   * the governance carve-out that keeps the PR gate from becoming a trap was a
   * dead letter. Found by the daemon at M3-13.
   */
  recovery: Readonly<Record<FaultKind, Recovery>> = RECOVERY,
): Decided {
  /**
   * **The backstop, read before the phase it is catching.**
   *
   * Every arm below is a phase deciding where the run goes next, and the
   * failure this catches is a phase that keeps deciding *stay here*. So it
   * cannot live inside one of them: the arm that is broken is the arm that
   * would have to notice.
   */
  const alive = overrunning(state, now)
  if (alive !== null) return theBackstop(state, now, alive)

  const decision = alsoSaying(dayOver(state, now), phaseOf(state, now, tick, recovery))
  // A partial load still dispatches its valid rows. A failed send keeps the batch for a bounded retry.
  if (!state.pendingLoadRefusals?.length || !askAgain(state, 'queue-refused')) return decision
  return { ...decision, commands: [wake('queue-refused'), ...decision.commands] }
}

/**
 * **The per-day flag, which belongs to no phase.**
 *
 * It is an observation about the week rather than a decision about this tick,
 * so it is said whatever the run is doing — a day that ran hot while the run
 * was holding for the window is still a day that ran hot. Prepended, because it
 * is the reason the events after it look the way they do.
 */
const alsoSaying = (extra: readonly EventDraft[], decided: Decided): Decided =>
  extra.length === 0 ? decided : { ...decided, events: [...extra, ...decided.events] }

function phaseOf(
  state: RunState,
  now: Instant,
  tick: Duration,
  recovery: Readonly<Record<FaultKind, Recovery>>,
): Decided {
  switch (state.phase) {
    case 'idle':
      return idle()

    case 'armed':
      return armed(state, now)

    case 'dispatching':
      return dispatching(state, now, tick)

    case 'holding':
      return holding(state, now)

    case 'settling':
      return settling(state, now)

    case 'feed-queue':
      return feedQueue(state, now)

    case 'reporting':
      return reporting(state, now)

    case 'recovering':
      return recovering(state, now)

    case 'degraded':
      return degraded(state, now, recovery)

    case 'escalating':
      return escalating(state, now)

    case 'stuck':
      return stuck()

    default: {
      const never: never = state.phase
      return never
    }
  }
}

/**
 * **Whether this day has spent more than a seventh of the whole window.**
 *
 * *"there needs to be some feedback or a flag around exceeding +14/15% on a
 * given 'day'."* A signal and not a gate: `overWeekCap` is what stops the run,
 * and a week well inside its cumulative total can still hold a day that ran
 * hot. This is how the log says which one.
 *
 * **A day's own spend is a difference, and the run needs both ends of it.** The
 * weekly percent is cumulative, so the day's consumption is the reading now
 * less the reading standing at the day's boundary. A run that started after
 * that boundary — which is every midnight run, for the day it starts in, since
 * the lane opens at 00:05 and the day opened at 05:00 the morning before — has
 * no such reading and says nothing. That is *this run cannot say*, and it is
 * not *the day spent nothing*.
 *
 * Once per day index per run: `RunState.daysOver` remembers, the way
 * `refusedRows` does, because the alternative is the same event on every tick
 * for the rest of the night.
 *
 * **The day index here is the clock's, and that is deliberate.** `weekCapFor`
 * reads the day the *run* began in, because a cap is a promise made at the
 * start; this is the per-day feedback signal, and a day is a day whoever is
 * spending in it. A night that crosses 05:00 can flag both days it touched.
 */
function dayOver(state: RunState, now: Instant): readonly EventDraft[] {
  const latest = state.week
  if (latest === null) return []

  const day = dayIndexOf(now, state.weekPlan, state.zone)
  if (state.daysOver.includes(day)) return []

  const opened = dayStartAt(now, state.weekPlan, state.zone)
  if (latest.readAt < opened) return []

  let atOpening: WeekReading | null = null
  for (const r of state.weekReads) {
    if (r.readAt > opened) continue
    if (atOpening === null || r.readAt > atOpening.readAt) atOpening = r
  }
  if (atOpening === null) return []

  const spentPct = latest.percent - atOpening.percent
  if (spentPct <= DAILY_SHARE_PCT) return []

  return [
    {
      at: now,
      origin: BY_THE_CORE,
      causedBy: null,
      kind: 'week.day_over',
      day,
      spentPct,
      sharePct: DAILY_SHARE_PCT,
    },
  ]
}

/* -------------------------------------------------------------- backstop -- */

/**
 * **A run needs a maximum life, and it is not the deadline.**
 *
 * §6.5 says the deadline governs what may **start** and never what must end,
 * and `refusalFor` below still says exactly that. Nothing here overturns it. A
 * task that outruns the cutoff is legitimate work and the run waits for it;
 * a task that outruns its own minutes is §5.2's, not this.
 *
 * What was missing is a bound on the **run**. On 26 August the midnight daemon
 * was still alive at 12:41 against a lane whose cutoff was 08:00: in `Settling`
 * since 07:35:01 with no phase change after it, holding 395 MB, appending to a
 * 10.5 MB log at thirty-five events a minute. `Settling` waits for running
 * tasks and that is correct; the task it was waiting on had been restarted and
 * would never resolve, so the wait had no end and nothing in the loop could
 * say so. A person noticed, five hours late.
 *
 * The specific defect has its own fix. This is the belt: whatever stops a phase
 * converging next, the run ends itself and the log says which phase and what it
 * was holding, rather than growing until somebody looks.
 *
 * **Half again the lane's span.** A healthy run ends at its cutoff, or shortly
 * after while `Settling` waits out the longest task that was allowed to start
 * before it — bounded by that task's minutes, which are hours short of this.
 * A run that has spent half its whole night settling is not settling. For the
 * midnight lane, `00:05 → 08:00` is 7h55m and the bound is 11h52m: nearly four
 * hours past the cutoff, which no healthy night has ever wanted, and 44 minutes
 * before the hand that killed the real one.
 */
export const MAX_LIFE_OF_A_SPAN = 1.5

/**
 * **M6-01 — and a lane with no cutoff still needs a bound.**
 *
 * There is no span to take half again of, so the run's own identity supplies
 * one: a run id is the local date and the lane, so a run alive on the next date
 * has outlived the thing it is named after. The core ships no values (§12.6),
 * so this is the documented default in the same shape as `TICK_INTERVAL` and
 * `REFILL_MARGIN` — the one figure the id itself names.
 *
 * A run whose cutoff was already behind it when it started gets this too. Half
 * again of a negative span is a run dead on arrival, and refusing to start a
 * night because the clock says so is a worse failure than a long one.
 */
export const MAX_LIFE_UNBOUNDED: Duration = hours(24)

function maxLifeOf(state: RunState): Duration {
  if (state.deadline === null || state.startedAt === null) return MAX_LIFE_UNBOUNDED
  const span = since(state.deadline, state.startedAt)
  return span > 0 ? duration(Math.round(span * MAX_LIFE_OF_A_SPAN)) : MAX_LIFE_UNBOUNDED
}

/**
 * How long the run has been alive, when that is past its maximum life, and
 * `null` whenever it is not.
 *
 * `Idle` is excluded because it is not a run in flight: the daemon writes
 * `run.ended` on the edge into it, and `startedAt` is `null` on either side of
 * a run anyway. Every other phase is included, `Stuck` and `Escalating` among
 * them — a run waiting on a human who is asleep is exactly what this is for.
 */
function overrunning(state: RunState, now: Instant): Duration | null {
  if (state.startedAt === null || state.phase === 'idle') return null
  const alive = since(now, state.startedAt)
  return alive > maxLifeOf(state) ? alive : null
}

/** §5.6 — the backstop steering, said once so the log names the rule. */
const BY_THE_BACKSTOP: Origin = { kind: 'core', rule: ruleId('a-run-has-a-maximum-life') }

/**
 * The backstop's answer: **report, and end normally.**
 *
 * It hands straight to `Reporting`, which is the ordinary end of a run — the
 * recap is built, published and waited for. A night that hit this is the night
 * he most needs to read, so skipping the recap would throw away the only
 * account of what went wrong.
 *
 * **Nothing is killed.** No command leaves here. Agents the run started keep
 * running; a task that outlives its run is the supervisor's business and §5.2
 * already weighs it. The run stops owning them, which is the honest statement,
 * and the recap's *Still going* is where they are named.
 *
 * The event is emitted once — `state.overran` is the log remembering that it
 * fired, so a run that spends its `recapWait` here does not say it twice.
 */
function theBackstop(state: RunState, now: Instant, alive: Duration): Decided {
  const decided = reporting(state, now)
  if (state.overran !== null) return decided

  const overran: EventDraft = {
    at: now,
    kind: 'run.overran',
    phase: state.phase,
    alive,
    limit: maxLifeOf(state),
    running: state.running.map((r) => r.task.id),
    locks: state.locks.map((l) => l.lock),
    fault: state.fault === null ? null : state.fault.fault.kind,
    origin: BY_THE_BACKSTOP,
    causedBy: null,
  }

  return { ...decided, events: [overran, ...decided.events] }
}

/* ------------------------------------------------------------------ idle -- */

/**
 * `Idle → Armed: any Source emits`.
 *
 * The edge produces no command, because §6 rule 1 already causes it: the
 * `source.emitted` line is in the log, and a run that has been armed is a run
 * whose log says a source spoke. There is nothing for policy to add, so the
 * honest answer is nothing, and the run stays idle until one does.
 */
function idle(): Decided {
  return at('idle')
}

/* ----------------------------------------------------------------- armed -- */

/**
 * `Armed → Idle: queue empty → 'queue-empty'`, `Armed → Holding: headroom =
 * full`, `Armed → Dispatching: headroom = room | unknown`.
 *
 * *Queue empty* is read as *nothing left that could be started*, which covers
 * the literally empty queue and the queue whose every task has already
 * resolved. A queue of tasks blocked on a precondition is not empty: those are
 * considered, refused and logged, which is §5.9's whole point.
 */
/**
 * **F-47 — whether an emptied queue is a question or an ending.**
 *
 * His rule, 25 August: *"a run refilling itself is toggleable, and needs a
 * cutoff. overnight runs always refill themselves and the cutoff should be
 * timed around what was previously said."*
 *
 * Asking is how a night keeps going: work arrives, finishes, and more is asked
 * for. A run scoped to a fixed set of tasks has nothing to refill with, and six
 * probe runs in a row asked and got the same answer back.
 *
 * **`until` is the cutoff and it needs no second field.** §6.5 already makes the
 * deadline govern what may *start*, and refilling is starting. So an overnight
 * lane asks all night and stops at `08:00`, and the recap is written then —
 * against what finished, listing what is still going, and never updated after.
 */
/**
 * **F-49 — how close to the deadline is too close to ask for more.**
 *
 * His rule, 25 August 01:41, after a run reached `Reporting` at 01:29 with six
 * hours of window left: *"when the queue empties, it should trigger you to keep
 * filling it to result in one recap being generated. if it is greater than 1hr
 * between the current time and the deadline, more work should be generated …
 * the daemon being still alive is correct, you writing a recap before adding
 * more tasks is incorrect."*
 *
 * An hour, because under one a task that starts produces a *Still going* line
 * and no result — §6.5 already refuses to start what cannot finish, and asking
 * for work nothing may start is the same mistake one step earlier.
 *
 * The core ships no values (§12.6), so this is the documented default in the
 * same shape as `TICK_INTERVAL` above: the one figure he named.
 */
export const REFILL_MARGIN: Duration = mins(60)

/**
 * **M6-01 — a lane with no cutoff has a deadline nothing is ever past.**
 *
 * `LaneConfig.until` accepts `null` now, so `state.deadline` does too. These
 * two read it once each way rather than every call site guarding for itself,
 * which is how the `23:59` lie was allowed to spread in the first place.
 */
const pastDeadline = (state: RunState, at: Instant): boolean =>
  state.deadline !== null && isAfter(at, state.deadline)

const beforeDeadline = (state: RunState, at: Instant): boolean =>
  state.deadline === null || isBefore(at, state.deadline)

/**
 * A run past its maximum life does not ask for more work. Without this
 * line the backstop and `Reporting`'s refill edge argue: the run is sent to
 * report, reads a queue with something in it, and leaves again. A lane with no
 * cutoff would do that forever, because `beforeDeadline` is always true for it.
 */
/**
 * **Whether the seven-day window is spent past what this run may take of it.**
 *
 * The latest weekly figure against `weekCapFor`, which is **the run's** cap and
 * not the clock's. This comment used to say the cap was this day's share of the
 * window, re-read every tick, so a night that crossed 05:00 gained the next
 * day's headroom while it was still spending. **Overruled 2 September 2026** —
 * *"you do not get access to that additional cap space until you are inside the
 * run that BEGINS within reset day 2."* The cap is fixed at the run's start now,
 * and `weekCapFor` carries the rest of the reasoning. If the old claim turns up
 * anywhere else, that is what killed it and when.
 *
 * The night's cap is still **cumulative** — *"the window should be checked
 * against what we can spend, not what the next days spend is"* — so a quiet
 * Monday banks headroom for Thursday instead of losing it. A lane running ahead
 * of the night is held to a budget above the figure standing when it started.
 *
 * Three ways this answers `false`, and each is the honest reading of a missing
 * fact rather than an optimistic default:
 *
 * - **Nothing has read a weekly figure.** A run that cannot see the window
 *   cannot be over it, and refusing every task on a figure nobody has is how
 *   an unread pane stops a night — 23 August, one layer over.
 * - **The figure is from a week that has already reset.** This is the currency
 *   test the weekly window gets *instead of* `isCurrent`, and it is a different
 *   rule for a different reason: the five-hour figure is checked against a face
 *   the pane painted, and this one against a cadence in config. A reading taken
 *   before the last reset measured a window that is gone.
 * - **There is no cap to be over.** `weekCapFor` answers `null` for a day lane
 *   with no reading since it started: there is no floor to budget above, and
 *   inventing one refuses work on a number nobody measured.
 */
const overWeekCap = (state: RunState, now: Instant): boolean => {
  const standing = weekAgainstCap(state, now)
  return standing !== null && standing.read >= standing.cap
}

/** The weekly figure and the cap it is held to, or `null` for each reason `overWeekCap` gives. */
function weekAgainstCap(
  state: RunState,
  now: Instant,
): { readonly read: Percent; readonly cap: Percent } | null {
  /**
   * *"If override is on, then things can continue to run forward as much as
   * time allows."* It suspends this cap and nothing else — the five-hour
   * ceiling, the deadline and the concurrency cap are different limits about
   * different things and are all still in force.
   *
   * **An override with a line moves the cap to it instead**. The
   * day's share is lifted and the week is held to the line he named, so a row
   * is admitted below it and refused at it. The reading rules below still
   * hold: an unread or reset week is not over anything.
   */
  const line = state.weekOverride ? state.weekOverridePct : undefined
  if (line === null) return null

  const read = state.week
  if (read === null) return null
  if (read.readAt < weekResetAt(now, state.weekPlan, state.zone)) return null

  const cap = line ?? weekCapFor(state, now)
  if (cap === null) return null

  return { read: read.percent, cap }
}

/**
 * **What the `claude` pool's meter reads: the higher of the five-hour figure
 * and the week against its cap.**
 *
 * The daemon fed the pool the five-hour figure alone. With every pool metered
 * the global week cap yields to the pools, so no Claude row was held to the
 * Claude week or the noon lane's daily share, and `underfilledPools` offered a
 * Claude pool whose week was spent as a pool with room. `codexWindowPercent`
 * takes the higher of Codex's two windows for the same reason: two clocks on
 * one account, and the tighter one stops the work.
 *
 * The week is restated on the pool's own scale, so it reads the ceiling
 * exactly when `overWeekCap` would refuse — `read / cap × ceiling`. Held to
 * 100: the restated week is a pace, not a pot, so a week far past its day's
 * share is over whatever the figure but has not spent past the whole of
 * anything, and must not read as overdrawn. `null` when neither half has a
 * figure.
 */
export function claudePoolPercent(
  fiveHour: Percent | null,
  state: RunState,
  now: Instant,
  ceilingPct: number,
): SpentShare | null {
  const standing = weekAgainstCap(state, now)
  const week =
    standing === null
      ? null
      : standing.cap <= 0
        ? spentShare(100)
        : spentShare(Math.min(100, (standing.read / standing.cap) * ceilingPct))
  const five = fiveHour === null ? null : spentShareOf(fiveHour)
  if (week === null) return five
  if (five === null) return week
  return five >= week ? five : week
}

/**
 * **Passing the cap stops refilling, and that is the whole of it.**
 *
 * *"If I don't say override, the run stops refilling."* Not a kill, not an
 * escalation, not a fault. Running tasks finish and the run ends cleanly on
 * what is in flight, by the same door a lane with nothing to refill leaves by.
 *
 * Getting this wrong is the failure that would matter: an escalation at three
 * in the morning, about a cap that will not clear for four days, is worse than
 * the silence it replaces.
 */
const mayRefill = (state: RunState, now: Instant): boolean =>
  state.overran === null &&
  state.stopped === null &&
  !grounded(state) &&
  /** A lane whose line is spent may start nothing, so asking for work to start is the same mistake. */
  !laneEnded(state, now) &&
  state.refill &&
  !weekStopsRefill(state, now) &&
  beforeDeadline(state, addTo(now, REFILL_MARGIN))

/**
 * **The week stops refilling only where the week is the meter.**
 *
 * With every pool metered, the Claude week is one pool's limit and not the
 * lane's: the `claude` pool reads it through `claudePoolPercent`, and a row
 * bound elsewhere is not held to it (`poolBudgetsGovern`). Yet refilling read
 * the global cap, so a spent Claude week ended a midnight lane at its next
 * empty queue with Codex at 20% and nothing to do. So the lane stops asking
 * when every pool is spent, which is the same fact read pool by pool.
 *
 * A config with no pools table, or any pool without a budget, keeps the week as
 * the lane's meter, for the reason `poolBudgetsGovern` gives: an unmetered pool
 * is a lane nobody is measuring.
 */
function weekStopsRefill(state: RunState, now: Instant): boolean {
  const pools = state.pools
  /** A benched pool is no lane, so neither its budget nor its lack of one counts. */
  const names =
    pools === undefined ? [] : Object.keys(pools).filter((name) => !isBenched(name, pools))
  if (pools === undefined || names.length === 0) return overWeekCap(state, now)
  if (names.some((name) => pools[name]?.budget === undefined)) return overWeekCap(state, now)
  return names.every((name) => poolBudgetSpent(name, state, pools, now))
}

/** The refusals no finishing task can clear: somebody has to edit the row or the config. */
const neverClears = (why: Refusal): boolean =>
  why === 'pin-names-no-runner' ||
  why === 'no-runner-serves-its-model' ||
  why === 'unknown-work-kind' ||
  why === 'work-kind-forbids-model' ||
  why === 'model-blocked' ||
  why === 'review-tier-refused' ||
  why === 'pool-benched'

/** Whether a pool, or any pool above it, is past its budget — `underfilledPools`' rule. */
const poolBudgetSpent = (
  pool: string,
  state: RunState,
  pools: PoolsConfig,
  now: Instant,
): boolean =>
  [pool, ...ancestorPools(pool, pools)].some((name) => {
    const budget = pools[name]?.budget
    return (
      budget !== undefined &&
      overPoolBudget(budget, readingForPool(name, state.poolReadings, pools, now))
    )
  })

/**
 * **A row that is only waiting is not a row nobody wrote.**
 *
 * Three waits clear without anyone doing anything, and a run holding a row
 * held by any of them is a run with work in hand:
 *
 * - **A full pool.** The slot frees when something finishes and `Dispatching`
 *   starts the row on the next tick. `at-the-parent-pool-cap` is the same fact
 *   one level up.
 * - **An unmet `after` whose tasks are still in this run.** The row starts when
 *   they resolve. *Still in this run* is the whole of the test: an `after`
 *   naming a task that has already resolved to nothing this run can finish —
 *   or that is not in the queue at all — is a wait that will never end, and
 *   that row really is one the desk has to look at.
 *
 * - **An unmet `file-exists` on the liveness marker of a task still in this
 *   run.** `var/liveness/<task>.json` names its writer by convention
 *   (`livenessWriterOf`), and a row gated on it waits on that task exactly as
 *   an `after` would: the writer drops the marker and the row starts. It is
 *   the same walk, with one difference — a writer that *finished* meets an
 *   `after` but not a marker it never wrote, so a finished writer is a wait
 *   that never ends. A glob of any other shape waits on the world, and no
 *   reading of the run can say it is coming. The adversarial review of 24
 *   September found the gap (row 25): one Claude seat free, a row behind a
 *   running task's marker, and *"there is nothing to run"* at the desk.
 *
 * Deliberately only those. `lock-held` clears by itself as well, but a
 * lock is held by a row that is *running*, and a run with something running is
 * not asked `queue-empty` anyway — adding it here would buy nothing and widen
 * a predicate whose whole job is to be narrow. `no-room` is money and is
 * `nothing-fits`' business, said so in `underfilledPools` already. A deadline
 * that has closed the queue is an ending, not a wait.
 *
 * **"Still in this run" is a walk of the `after` graph, not a look at one
 * row.** It used to read *not resolved*, which a row that can never start also
 * is. Two rows waiting on each other, a row waiting on itself, and a chain
 * whose last link names a task nobody queued or the run abandoned all read as
 * waiting, so the desk was never asked while the run sat in `dispatching`
 * with nothing running — until the deadline, and on noon until the 24-hour
 * backstop. The adversarial review of 24 September found it, and
 * `adversarial/queue-after-edges.test.ts` holds every shape.
 *
 * So a named task is coming only when its chain ends at something that will
 * move without a person: a task that finished, one that is running or
 * started, or a pending row `comesOfItself` admits. A task met twice on one
 * path is a cycle, and a cycle never comes. Every unfinished task in the
 * `after` has to be coming, because the `after` waits for all of them — one
 * dead name is a wait that never ends, however many live ones sit beside it.
 */
const someRowIsMerelyWaiting = (
  state: RunState, now: Instant, failed = behindFailedReviews(state, now),
): boolean => {
  const room = freeRoom(headroomOf(state, now), claudeCommitment(state))
  const used = poolUsesFor(state)
  const view = queueView(state)

  const refusalOf = (task: Task) =>
    refusalFor(task, state, now, room, state.running.length, state.locks, used)

  const atAPoolCap = (task: Task): boolean => {
    const refusal = refusalOf(task)
    return refusal !== null && waitsOnAPool(refusal.why)
  }

  const moving = somethingInFlight(state)

  /**
   * A prerequisite whose own preconditions are met comes if it could start
   * now, or if anything is in flight and its refusal is one a finishing task
   * can clear — a slot, a lock, or the money a running task has committed.
   * That last is the 23 September fixture: its prerequisite is refused
   * `no-room` against three running rows, and starts when one of them ends.
   * With nothing in flight nothing will end, so only a row that could start
   * now comes. A pin that names no runner never clears, nor does a chain with
   * no runner that can start its model. One held by a
   * precondition the world has to meet comes too: that is the asset bridge's
   * to clear, not a fault in the graph.
   */
  const comesOfItself = (task: Task, path: ReadonlySet<TaskId>): boolean => {
    const unmet = preconditionsOf(task).find((p) => !preconditionMet(p, state.world, now))
    if (unmet === undefined) {
      const refusal = refusalOf(task)
      return refusal === null || (moving && !neverClears(refusal.why))
    }
    if (unmet.kind !== 'after' && unmet.kind !== 'after-pass') return true
    return unmet.tasks.every((t) => stillComing(t, path))
  }

  const stillComing = (task: TaskId, path: ReadonlySet<TaskId>): boolean => {
    if (state.world.finished.includes(task)) return true
    if (failed.has(task) || path.has(task)) return false
    const q = view.find((v) => v.task.id === task)
    if (q === undefined || q.kind === 'resolved') return false
    if (q.kind === 'running' || state.started.includes(task)) return true
    if ((state.heldRows ?? []).some((h) => h.task === task && isMissingFolderHold(h.why))) return false
    return comesOfItself(q.task, new Set([...path, task]))
  }

  /** The queued task a liveness-marker glob names, if it names one this run holds. */
  const markerWriter = (writer: string): TaskId | undefined =>
    view.find((v) => String(v.task.id) === writer)?.task.id

  return startable(state).some((task) => {
    if (failed.has(task.id)) return false
    const unmet = preconditionsOf(task).find((p) => !preconditionMet(p, state.world, now))
    if (unmet === undefined) return atAPoolCap(task)
    const path = new Set([task.id])
    if (unmet.kind === 'after' || unmet.kind === 'after-pass') return unmet.tasks.every((t) => stillComing(t, path))
    const writer = livenessWriterOf(unmet)
    const named = writer === null ? undefined : markerWriter(writer)
    return (
      named !== undefined && !state.world.finished.includes(named) && stillComing(named, path)
    )
  })
}

/** A task running, or started and not yet resolved — something that will end by itself. */
const somethingInFlight = (state: RunState): boolean => {
  if (state.running.length > 0) return true
  const view = queueView(state)
  return state.started.some((id) => view.some((q) => q.task.id === id && q.kind !== 'resolved'))
}

/**
 * **Nothing is running, nothing started, and every row left waits on an
 * `after` or a liveness marker that will never be met.**
 *
 * `askingForWork` asks only on a lane that refills. On one that does not —
 * noon, whose only end is the 24-hour backstop — a cycle or a chain behind an
 * abandoned task sat in `dispatching` saying nothing, and the held lane claim
 * refused the next day's noon as well. This is the ask for that shape, on
 * every lane: no refill will ever start these rows, and only a person can.
 * A marker under `var/liveness` that no queued row writes is the same wait as
 * an `after` on a row nobody queued; a glob elsewhere waits on the
 * world, which can still write it, so it stays quiet.
 *
 * Deliberately narrow. A row refused for money, a fault backoff or the week
 * cap is not this — each has its own reading, and the week cap is silence on
 * purpose (`mayRefill`). Only an unmet `after` that `someRowIsMerelyWaiting`
 * or marker has found dead qualifies.
 */
const stuckOnDeadAfters = (state: RunState, now: Instant, started: Acts): boolean => {
  if (state.overran !== null || state.stopped !== null || grounded(state)) return false
  if (started.commands.some((c) => c.kind === 'start-task')) return false
  if (somethingInFlight(state)) return false
  const rows = startable(state)
  return (
    rows.length > 0 &&
    !someRowIsMerelyWaiting(state, now) &&
    rows.every((task) => {
      const unmet = preconditionsOf(task).find((p) => !preconditionMet(p, state.world, now))
      return unmet !== undefined && (unmet.kind === 'after' || unmet.kind === 'after-pass' || livenessWriterOf(unmet) !== null)
    })
  )
}

/**
 * **M7-08 — the run wants more work, and the unit of wanting is the pool.**
 *
 * Two readings, and the first is the old one kept whole: a lane with nothing it
 * could start wants work whatever its pools say, which is the answer a config
 * with no `pools` table still gets. The second is `underfilledPools` — a pool
 * that could take a row and has none — and on a config that names its pools it
 * covers the first, because a lane with nothing startable leaves every pool
 * with room speaking for no row.
 *
 * It is a live read of state every tick, which is what `askAgain`'s contract
 * requires of every predicate that raises a question: a queue edit that fills
 * the idle pool makes this false and the question void, and the fold drops the
 * row on `queue.edited` without anything here remembering it.
 *
 * **And a run with a row that is merely waiting does not want more work.**
 * That clause is the 23 September fix. `2026-09-23-early-moba-world` had
 * eleven of thirteen rows pending, every one of them bound for `claude`, and
 * `claude` was full at three of three: 390 `run.no_room` refusals reading
 * `at-the-pool-cap` and 261 reading `precondition-unmet`, and not one row that
 * could not eventually start. The other pools had free slots and no rows, so
 * `underfilledPools` was non-empty and `queue-empty` went to the desk — *"There
 * is nothing to run"*, to a lane with eleven things to run. His words: *"'there
 * is nothhing to run' is firing needlessly based on the additional lanes. we
 * should stop and fix that."* Each ask costs a whole-context turn at the desk.
 *
 * A pool that frees a slot starts the row itself; a task that finishes clears
 * the `after` that was holding the next one. Neither needs a person, so
 * neither is a question.
 */
const wantsMoreWork = (state: RunState, now: Instant): boolean => {
  const failed = behindFailedReviews(state, now)
  return !someRowIsMerelyWaiting(state, now, failed) &&
    (startable(state).every((task) => failed.has(task.id)) || underfilledPools(state, now).length > 0)
}

/** `wantsMoreWork`, and the run is allowed to act on wanting it. */
const askingForWork = (state: RunState, now: Instant): boolean =>
  mayRefill(state, now) && wantsMoreWork(state, now)

/**
 * **F-52 — how many times one question may be put into a pane that never takes
 * it.**
 *
 * Three, and the third is the last. One attempt catches nothing: a pane
 * mid-turn is ready a minute later and that is the ordinary case. Unbounded
 * catches the wrong thing — the night of 26 August put `queue-empty` into a
 * pane that did not exist eighty-four times, which is not persistence, it is
 * the run doing nothing all night with a straight face. Past the cap the
 * question stops being asked and stays in `undelivered`, where the recap says
 * it.
 *
 * **One kind is exempt, and a log read without knowing that reads as a broken
 * counter.** `build-recap` is re-asked by the `reporting` arm below without
 * consulting `askAgain`, and is bounded by `recapWait` instead — the comment
 * there says why. So a run log showing six, ten or fourteen `build-recap`
 * asks against a cap of three is the exemption working, not the count
 * resetting. The night of 18 September was read the other way and cost a
 * dispatch; `the-cap-was-never-reset.test.ts` holds both halves together so
 * neither can be read alone.
 */
export const RESEND_CAP = 3

/**
 * F-49, widened by F-52 — whether this question is still worth putting.
 *
 * No row is *never asked*. A count with nothing landed is *put, and it did not
 * reach her*, which is the case this re-offers: the run holds the question and
 * puts it again next tick, so the tick the pane answers again is the tick it
 * arrives. `landed > 0` ends it — the question is hers now and the run waits on
 * the answer, not the delivery.
 *
 * **The predicate that raised the question is re-tested every tick, because
 * every caller is a live read of state rather than a stored intent.** A
 * `queue-empty` that a refilled queue has since answered is void, and the fold
 * drops its row on `queue.loaded`; nothing here re-offers it. That is
 * `retry-retests-its-predicate` and it is why there is no redelivery queue.
 */
const askAgain = (state: RunState, kind: PromptKind): boolean => {
  const open = state.asked[kind]
  return open === undefined || (open.landed === 0 && open.asks < RESEND_CAP)
}

/**
 * Rows that have not started and were held for disk, paths, refused starts, a
 * folder that does not exist (`missing-folder`), a pane that would load
 * without its allowlist or login (`pane-agent`) or an effort Codex does not
 * list for the model (`effort-codex`): work the run has that did not
 * start, reported when the run ends.
 */
function diskHeldRows(state: RunState): readonly Task[] {
  const held = new Set((state.heldRows ?? []).filter((h) => h.why.startsWith('disk-') || h.why.startsWith('paths-') || h.why.startsWith(REFUSED_START_HOLD) || h.why.startsWith(HOST_HOLD) || h.why.startsWith(MODEL_SERVER_HOLD) || isPaneAgentHold(h.why) || isMissingFolderHold(h.why) || isCodexEffortHold(h.why)).map((h) => h.task))
  return queueView(state).flatMap((q) =>
    q.kind === 'pending' && !state.started.includes(q.task.id) && held.has(q.task.id) ? [q.task] : [],
  )
}

/** The daemon's ten-minute hold on a row whose start was refused three times; it lifts on its own. */
const REFUSED_START_HOLD = 'start-refused'

/** The daemon's hold on a row no configured host can take yet; it lifts once one can. */
const HOST_HOLD = 'host-wait'
/** The daemon's hold on a `pi` row while another pane has its model server; it lifts when the server is free. */
const MODEL_SERVER_HOLD = 'model-server:'

/**
 * Rows that have not started and wait on a hold the world lifts (free disk
 * space, an overlapping pull request landing, or a refused start's ten minutes
 * passing): work the run has that is not startable yet. A row with a permanent
 * path hold (no cwd, a newline, a brace glob) cannot lift on its own.
 */
function resumableHeldRows(state: RunState): readonly Task[] {
  const held = new Set(
    (state.heldRows ?? [])
      .filter((h) => h.why.startsWith('disk-') || h.why.startsWith(REFUSED_START_HOLD) || h.why.startsWith(HOST_HOLD) || h.why.startsWith(MODEL_SERVER_HOLD) ||
        (h.why.startsWith('paths-') && !PERMANENT_PATH_HOLDS.some((permanent) => h.why.startsWith(permanent))))
      .map((h) => h.task),
  )
  return queueView(state).flatMap((q) =>
    q.kind === 'pending' && !state.started.includes(q.task.id) && held.has(q.task.id) ? [q.task] : [],
  )
}

/** A disk- or path-held row that may still start before the deadline keeps a run that may not refill open. */
const waitingOnHeldRows = (state: RunState, now: Instant): boolean =>
  resumableHeldRows(state).length > 0 && !queueClosed(state, now)

function armed(state: RunState, now: Instant): Decided {
  if (startable(state).length === 0) {
    const refilling = mayRefill(state, now)
    const asking = refilling && askAgain(state, 'queue-empty') ? [wake('queue-empty')] : []
    /**
     * **F-49 — the second door out of the same defect.**
     *
     * `Armed → Idle` is `run.ended` in the daemon, so a refilling lane that was
     * armed with nothing in its queue asked `queue-empty` and ended in the same
     * tick — the question put and the run gone before any answer could reach
     * it. That is worse than the 01:29 recap, because it produces no recap at
     * all. `FeedQueue` is where a run waits for work, and this is a run waiting
     * for work.
     *
     * A lane that does not refill still ends here, which is noon: its queue is
     * filled by him or by the self-improvement backlog, and an emptied one is
     * the run finishing.
     */
    /**
     * **A stopped run reports; it does not simply vanish.** `Armed → Idle` is
     * `run.ended` and nothing else — no publish, no `build-recap`. That is the
     * right ending for a noon lane whose queue drained, and it is the wrong one
     * for a stop, because the recap saying *he stopped this at 17:04* is the
     * record the SIGTERM did not leave.
     */
    // A row held for disk that never ran is something to report, as a stop is.
    const ending = state.stopped === null && diskHeldRows(state).length === 0 ? 'idle' : 'reporting'
    /**
     * **A grounded run with nothing to start is still a run.** `Armed → Idle`
     * is `run.ended`, and ending is the one thing a grounding must not do. It
     * waits here, and `unground` lets the next tick decide as though nothing
     * had happened.
     */
    if (grounded(state)) return at('armed')
    /**
     * **A run whose only waiting rows are held is still a run.** A held row
     * starts when its hold lifts (a large-output row when disk space returns),
     * so ending here would lose it.
     */
    if (!refilling && waitingOnHeldRows(state, now)) return at('armed')
    /**
     * A run that may not refill ends here, so an unread file would end it with
     * that file's rows never read. One that refills waits in `FeedQueue` as
     * before, and asking for work there is still right.
     */
    if (!refilling && waitingOnAFile(state, now)) return at('armed')
    return at(refilling ? 'feed-queue' : ending, { commands: asking, events: [] })
  }

  const room = headroomOf(state, now)
  if (room.kind === 'full') return holdTheClaudeWindow(state, now, room)

  return at('dispatching', dispatchFrom(state, now, room))
}

/* ----------------------------------------------------------- dispatching -- */

/**
 * `Dispatching → Dispatching: task ends, room remains`, `→ Holding: headroom =
 * full`, `→ Settling: all tasks resolved`, `→ Settling: deadline, nothing new
 * starts`, `→ FeedQueue: a Source unblocked a precondition`, `→ Degraded:
 * fault` and `→ Recovering: our own run id has no live owner`.
 *
 * The fault is read first. §6.1 makes `Degraded` a first-class state rather
 * than an exception, and every other decision below — adopting an orphan,
 * reading the window, starting a task — goes through the seam the fault may
 * have broken.
 *
 * A task decided abandoned this tick still holds its lock and its reservation
 * here. The release is an event the daemon appends, and the next tick reads it.
 * Simulating it would be `decide` guessing at a command's result.
 */
/**
 * §5.1 — *"`unparseable` is a separate answer from `all-stale`. If agents are
 * working and not one pane's status line parses, either Claude Code's status
 * bar has changed shape or the five-hour window has just rolled."* The fault is
 * the same for both, and the retries in `RECOVERY` are what tell them apart: a
 * roll clears when a pane paints again, and a new shape outlasts every retry
 * and escalates, because a human has to look at the new one.
 *
 * `degraded` asks this same function whether the fault still stands
 * (`stillStands`), so the rule that raises it is the rule that clears it.
 *
 * `headroom` answered `unparseable` correctly from M1 and **nothing ever
 * constructed the fault**, so a daemon whose regex had gone stale kept
 * dispatching on *unknown proceeds*, blind to the window, with nobody told.
 * M4-10 caught it: seven window reads, every pane absent, and the run went on.
 *
 * `unknown proceeds` is safe because §7 row 11 catches a window that is really
 * gone. It is not safe when the reason we cannot read the window is that we no
 * longer know how — that is the one case where a human has to look.
 */
function statusBarChanged(state: RunState, now: Instant): EventDraft | null {
  /**
   * The run read this window's reset face and the reset has passed, so a blank
   * bar is the roll until a Claude agent has had `ROLL_GRACE` to paint it, and
   * `headroomOf` reads that as a fresh window rather than `unknown`. 14
   * September: no agent spoke for 2 minutes 40 seconds, and eight retries at
   * fifteen seconds escalated a roll. See `justRolled`.
   */
  const room = headroomOf(state, now)
  if (room.kind !== 'unknown' || room.why !== 'unparseable') return null
  /**
   * Only a row in the pool the status line reads can paint it. A row in
   * another pool never paints a Claude `5h` segment, so while only such rows
   * run, an unparseable line is not a fault.
   */
  if (!state.running.some((r) => paintsTheStatusLine(r, state))) return null
  return {
    at: now,
    kind: 'fault.raised',
    fault: { kind: 'status-line-unparseable', panes: state.readings.length },
  }
}

function dispatching(state: RunState, now: Instant, tick: Duration): Decided {
  if (state.fault !== null) return at('degraded')

  const lost = noLiveOwner(state, now, tick)
  if (lost !== null) return at('recovering', { commands: [wake(lost)], events: [] })

  const room = headroomOf(state, now)
  if (room.kind === 'full') return holdTheClaudeWindow(state, now, room)

  const stale = statusBarChanged(state, now)
  if (stale !== null) return at('degraded', { commands: [], events: [stale] })

  const ended = abandonments(state, now)

  /**
   * §6.5's asset bridge. A source satisfied a precondition and the task it
   * unblocked can start, so selection goes to `FeedQueue`, which is the phase
   * that owns it — and which says `feed-queue` out loud when it picks the work
   * up. Nothing starts in this tick, and nothing is lost: the next one starts
   * it, and the task leaves the pending set, so the edge does not fire twice
   * for the same work.
   */
  if (unblockedByTheWorld(state, now, room).length > 0) {
    return at('feed-queue', { commands: ended, events: [] })
  }

  const started = dispatchFrom(state, now, room)

  /**
   * **M7-08 — the ask a busy lane with an idle seat had no way to make.**
   *
   * `Dispatching` never asked for work. It did not need to while the question
   * was *is the lane's queue empty?*, because an emptied queue leaves by
   * `onward` to `Settling` or by `Armed`'s empty branch, and the arms on the
   * far side of both of those ask. An under-filled pool is the case neither
   * reaches: rows are pending, tasks are running, the run stays here, and the
   * free seat is nobody's business. Run `2026-09-22-midnight` sat in this arm
   * from 00:18:01 to 00:49:02 with a one-seat pool free for fifteen minutes of
   * it, and sent `queue-empty` zero times all night.
   *
   * **The ask is made here rather than by handing the tick to `FeedQueue`.**
   * That was the first shape and it was wrong twice over. The run is not
   * waiting for work — it has work running and wants more — and `FeedQueue` is
   * the phase for a run that is waiting. And it cost a tick: routing through
   * another phase to say one sentence delays everything this arm does by as
   * many ticks as the question is asked, which `blocked-mid-task` and
   * `execute`'s replay rig both caught as a fault that arrived late and an
   * orphan that was never adopted.
   *
   * A pool that is under-filled cannot be one `started` is about to fill: a
   * pool with a row the run could start is spoken for, and a spoken-for pool
   * is not under-filled. So the reading taken before the dispatch is still
   * true after it.
   *
   * **`askAgain` bounds it, as it bounds every other use of this question.**
   * Three asks, stopping the moment one lands, and let back in by the fold
   * when a queue edit makes the question void.
   *
   * `stuckOnDeadAfters` is the same question from a lane that may not refill:
   * nothing running, and every row waiting on an `after` that will never be met.
   */
  const asking: readonly Command[] =
    (askingForWork(state, now) || stuckOnDeadAfters(state, now, started)) &&
    askAgain(state, 'queue-empty')
      ? [wake('queue-empty')]
      : []

  return at(onward(state, now, started), {
    commands: [...ended, ...started.commands, ...asking],
    events: started.events,
  })
}

/**
 * Where the run goes when the window is readable and nothing was unblocked.
 * Starting anything keeps it dispatching; otherwise `Settling` takes it, either
 * because there is nothing left to resolve or because the deadline has closed
 * the door on everything still pending.
 *
 * *Nothing runs out here.* §6.5: the deadline governs what may **start**, never
 * what must end. `Settling` waits for the running tasks; it does not kill them.
 */
function onward(state: RunState, now: Instant, started: Acts): Phase {
  if (started.commands.some((c) => c.kind === 'start-task')) return 'dispatching'
  const folderless = waitingOnAFolder(state)
  const failed = behindFailedReviews(state, now)
  if (queueView(state).every((q) => q.kind === 'resolved' || folderless.has(q.task.id) || failed.has(q.task.id))) {
    return waitingOnAFile(state, now) ? 'dispatching' : 'settling'
  }
  return queueClosed(state, now) ? 'settling' : 'dispatching'
}

const dependsOnAny = (task: Task, ids: ReadonlySet<string>): boolean =>
  preconditionsOf(task).some((p) =>
    (p.kind === 'after' || p.kind === 'after-pass') && p.tasks.some((t) => ids.has(t)),
  )

// A finished review cannot change its verdict in this run. Its unstarted
// dependants cannot finish either. Follow completion edges and missing
// liveness markers that those dependants would have written.
function behindFailedReviews(state: RunState, now: Instant): ReadonlySet<string> {
  const failed = new Set<string>()
  if (state.world.finished.length === 0) return failed
  const pending = queueView(state).filter((q) => q.kind === 'pending' && !state.started.includes(q.task.id))
  for (const { task } of pending) {
    if (preconditionsOf(task).some((p) => p.kind === 'after-pass' && failedReview(p.tasks, state.world))) failed.add(task.id)
  }
  for (let size = 0; size !== failed.size;) {
    size = failed.size
    for (const { task } of pending) {
      const waitsOnMarker = preconditionsOf(task).some((p) => {
        const writer = livenessWriterOf(p)
        return writer !== null && failed.has(writer) && !preconditionMet(p, state.world, now)
      })
      if (dependsOnAny(task, failed) || waitsOnMarker) failed.add(task.id)
    }
  }
  return failed
}

/**
 * With nothing running, the rows that wait only for a missing folder: each
 * `missing-folder` row, and on a lane that does not refill each row `after` one
 * of them. They hold no run open, here as in `armed`: the run settles and its
 * recap lists them. A refilling lane keeps the rows behind, since `Reporting`
 * would hand them straight back to `FeedQueue`.
 */
function waitingOnAFolder(state: RunState): ReadonlySet<TaskId> {
  const waiting = new Set<TaskId>()
  if (state.running.length > 0) return waiting
  for (const hold of state.heldRows ?? []) if (isMissingFolderHold(hold.why)) waiting.add(hold.task)
  for (let size = 0; !state.refill && size !== waiting.size;) {
    size = waiting.size
    for (const { task } of queueView(state)) {
      if (dependsOnAny(task, waiting)) waiting.add(task.id)
    }
  }
  return waiting
}

/**
 * **A queue file that did not parse is not a file whose rows all finished.**
 *
 * Its rows are not in `queue`, so without this a run that had started nothing
 * else read as done: on 24 September a zero-byte proposal beside a good
 * `tasks.json` ended a `noon` run in its first tick, and the same shape
 * mid-run would settle a lane the moment its last readable row resolved. The
 * run waits instead, and the tick the file parses, `queue.fileRead` takes it
 * out of `unreadFiles` and its rows arrive as `add` edits. The tick it is
 * deleted, the same event takes it out with no rows to follow.
 *
 * A closed queue still ends the run. The deadline and a stop both mean
 * nothing more may start, and a file's rows are only more to start.
 */
const waitingOnAFile = (state: RunState, now: Instant): boolean =>
  (state.unreadFiles ?? []).length > 0 && !queueClosed(state, now)

/**
 * **Nothing in the queue may start again, whether the clock said so or he did.**
 *
 * Without the second half a stopped run holding one unstarted row stays in
 * `Dispatching` for ever: `startWhatFits` refuses the row every tick, so
 * nothing is started and nothing is resolved, and the arm that would notice is
 * the arm that keeps deciding *stay here*. That is the shape the maximum-life
 * backstop was written for, and reaching the backstop is not what a graceful
 * stop looks like.
 *
 * **The lane's own line closes it too.** `refusalFor` refused every row
 * `lane-ended` once the `endsWith` pool was spent, and this did not ask, so
 * `2026-10-02-noon` held seven rows nothing could start from 1:29 PM, said
 * `lane-ended` on every tick, and was still in `Dispatching` when the midnight
 * lane fired at 12:05 AM — the shape the paragraph above describes, reached by
 * a third road. `Settling` already reads the line (`roomLeft`), so the run
 * settles, waits out what is running, and reports.
 */
const queueClosed = (state: RunState, now: Instant): boolean =>
  state.stopped !== null || laneEnded(state, now) || deadlineClosesTheQueue(state, now)

/**
 * **Grounded, and not also stopped.** A grounding holds the run where it is;
 * a stop ends it. Both at once is a person who grounded the run and then
 * decided the night was over, so the stop is read and this is not.
 *
 * It is deliberately **not** part of `queueClosed`. A closed queue sends the
 * run to `Settling` and on to `Reporting`, which is a stop's road. A grounded
 * run's queue is only waiting, so `Dispatching` keeps it, refuses every row
 * with `run-grounded`, and the first tick after `unground` starts them.
 */
const grounded = (state: RunState): boolean => state.grounded !== null && state.stopped === null

/* --------------------------------------------------------------- holding -- */

/**
 * `Holding → Dispatching: reset reached, re-read` and `Holding → Settling:
 * deadline passed while holding`.
 *
 * §5.1 calls this the load-bearing backstop: *"without it, 'unknown proceeds'
 * is reckless rather than deliberate"*. So a hold **resumes**. It ends at
 * `state.holdUntil`, the window is read again, and the run carries on — and if
 * it reads full again the run holds again rather than giving up.
 *
 * §7 row 11 is the failure this closes: agents died mid-task saying progress
 * was saved and nothing picked them back up. The reason a hold was taken
 * cannot be read back out of `RunState`.
 *
 * **Decision 66 — what the run was still carrying continues in place.** It
 * used to wake `resume-after-limit`, which asks the assistant to restart what
 * died; the objection to restarting was always that it redoes expensive
 * irreversible steps. It does not have to. The pane and its context survive a
 * hold, so every running task gets one `continue` into the pane that already
 * holds it, and nothing is redone.
 *
 * **What was started finishes first**, and that is two facts rather than a
 * preference. The continuations are commanded before anything new, and their
 * budgets are already inside `remainingCommitment`, so `startWhatFits` is
 * offered only the room left over after them. A newer or larger task cannot
 * take the window out from under work that is already half done.
 */
function holding(state: RunState, now: Instant): Decided {
  if (state.fault !== null) return at('degraded')
  if (pastDeadline(state, now)) return at('settling')
  /**
   * **A stop ends a hold that is carrying nothing.** A stop is a deadline that
   * arrived early, and without this line a run stopped while holding stayed
   * `holding` until the instant it held for — the daemon now wakes the hold for
   * a control file, and `decide` has to let the stop through when it does.
   *
   * Only with nothing running. A hold with work in flight ends in one
   * `continue` per pane (Decision 66), and cutting it short would strand
   * exactly the work a stop promises to leave alone — `stop-that-stops.test.ts`
   * holds that half.
   */
  if (state.stopped !== null && state.running.length === 0) return at('settling')
  if (state.holdUntil !== null && isBefore(now, state.holdUntil)) return at('holding')

  const room = headroomOf(state, now)
  if (room.kind === 'full') return holdTheClaudeWindow(state, now, room)

  /**
   * Only a task in the Claude pool hit the limit. A task in another pool went
   * on working through the hold — it may have started as the hold began — and a
   * `continue` typed into its pane would land mid-turn.
   */
  const outstanding: readonly Command[] = state.running
    .filter((r) => spendsTheClaudeWindow(runningPool(r, state), state))
    .map((r) => ({
      kind: 'continue',
      task: r.task.id,
      pane: r.pane,
    }))
  const resumed = startWhatFits(state, now, room)

  return at('dispatching', {
    commands: [...outstanding, ...lostToTheLimit(state), ...resumed.commands],
    events: resumed.events,
  })
}

/**
 * **Decision 66's other half — the case a `continue` cannot cover.**
 *
 * A pane that survived the hold is continued in place and nothing is redone.
 * A pane that did not leaves a task the run started, has no sentinel for, and
 * has nothing to continue into: `running` no longer holds it, so the loop above
 * commands nothing about it and the task sits until the deadline. That is §7
 * row 11 exactly — *agents died mid-task saying progress was saved, and nothing
 * picked them back up.*
 *
 * `resume-after-limit` is the prompt written for it, and until this it was the
 * third `PromptKind` with a template, a skill, a render slot and no producer.
 * Asked once per hold-exit, because it is asked about the state of the run
 * rather than about a tick.
 */
function lostToTheLimit(state: RunState): readonly Command[] {
  const alive = new Set(state.running.map((r) => r.task.id))
  /**
   * `started` only grows, and an abandon writes no sentinel, so reading only
   * the sentinels named a task abandoned hours before the window filled as lost
   * to the limit. `queueView` calls a task resolved on either, and the
   * abandoned list is read too for a task the queue no longer holds.
   */
  const settled = new Set([
    ...state.sentinels.map((s) => s.task),
    ...state.abandoned.map((a) => a.task),
    ...queueView(state).flatMap((q) => (q.kind === 'resolved' ? [q.task.id] : [])),
  ])
  const lost = state.started.filter((t) => !alive.has(t) && !settled.has(t))
  return lost.length === 0 ? [] : [wake('resume-after-limit')]
}

/* -------------------------------------------------------------- settling -- */

/**
 * `Settling → FeedQueue: time and headroom left` and `Settling → Reporting: no
 * time or no headroom`.
 *
 * **It waits.** A task still running is a task the run has not finished, and
 * the deadline is not a reason to end it (§6.5). The only command that leaves
 * here is §5.2's closure of a task that will never write a sentinel, which is
 * what stops the wait being forever.
 *
 * §7 row 23: a worktree left holding uncommitted work is **kept and reported**,
 * never discarded. Nothing here cleans up behind a task, and that is the whole
 * of the row — the reporting is the recap's job.
 */
function settling(state: RunState, now: Instant): Decided {
  if (state.running.length > 0) {
    return at('settling', { commands: abandonments(state, now), events: [] })
  }

  /**
   * **F-56 — the wake he asked for on 25 August, finally read by something.**
   *
   * *"A wake when all the sentinels defined as needed by what is in the queue at
   * the beginning of the noon run, because the noon run is refill false. So
   * there is a contract there that should wake you when the noon run is
   * definitively finished."*
   *
   * `complete` has been computed since F-54 and `decide` never read it, so the
   * run's ending was derived from a proxy — the queue being empty and nothing
   * running — rather than from the sentinel set that actually says the work is
   * done. This is the completion test doing the deciding.
   *
   * **A refilling lane is exempt and that is deliberate.** F-49: *"we should not
   * be writing a recap at 130 in the morning in any circumstances."* Midnight's
   * queue draining is a request for work, not the end of a night, so only a lane
   * with nothing to refill can be definitively finished early.
   */
  /**
   * **A stop ends here, and only here.** Everything the run was carrying has
   * settled — that is what reaching this line past the guard above means — so
   * this is the moment his instruction is fully honored: nothing was killed,
   * nothing new was started, and the run goes to write its recap.
   */
  if (state.stopped !== null) return at('reporting')

  /**
   * **Grounded: everything has settled and the run still does not report.**
   * This is the line that keeps surgery from becoming an ending — a run whose
   * last task finished while it was on the ground waits here, and `unground`
   * lets it go back for work or report by the ordinary rule below.
   */
  if (grounded(state)) return at('settling')

  const facts = recapFactsFor(state)
  /**
   * `expected.length > 0` is not a formality. `every()` over an empty list is
   * true, so a run that has claimed and owes nothing yet is vacuously complete —
   * and `decide-settle`'s *settling, with time and headroom left* caught exactly
   * that: a queue holding work, nothing started, and this would have reported.
   * A run that owed nothing has nothing to be definitively finished about, and
   * leaves by the ordinary path.
   */
  if (!state.refill && facts.expected.length > 0 && facts.complete) return at('reporting')

  const timeLeft = beforeDeadline(state, now)
  /**
   * **A full Claude window is no headroom only for a row that would spend it.**
   * The run reported on it while a row bound for Codex waited to start, though
   * `holdTheClaudeWindow` would have started that row on the same tick.
   */
  const roomLeft =
    !laneEnded(state, now) &&
    (headroomOf(state, now).kind !== 'full' ||
      startable(state).some((task) => mayLandOffTheClaudeWindow(task, state)))

  return at(timeLeft && roomLeft ? 'feed-queue' : 'reporting')
}

/* ------------------------------------------------------------ feed queue -- */

/**
 * `FeedQueue → Dispatching: a runnable task selected` and `FeedQueue →
 * Reporting: nothing runnable`.
 *
 * *"That is the loop continuing until the work is finished rather than until
 * the clock says stop"* (§6.5). A run that empties early with window and time
 * left comes through here rather than going to `Reporting`, and it is the
 * reason `feed-queue` is not a separate skill in this design.
 *
 * Selection is `select` and nothing else, so *runnable* means what §5.9 says
 * it means and precondition-satisfied is part of it. The asset bridge needs no
 * special path: the `path` source emits, `world.paths` gains an entry, the task
 * blocked on `file-exists` becomes runnable, and it is picked up here if there
 * is window and time.
 *
 * **The prompt rides on a start, and not when the pass left only pool waits.**
 * Run `2026-09-25-midnight` put `feed-queue` to the desk 18 times by 02:15,
 * each a whole-context turn and each on a tick the daemon had already started
 * something, telling the desk that 4 to 8 rows were runnable now. They were
 * the rows the same pass had refused `at-the-pool-cap`: `assistant-channel-spec`
 * waited on `claude` for 4850 seconds and was counted runnable on every tick
 * of it. A pool cap clears when a running row ends, and the daemon starts the
 * waiting row itself on that tick — so a prompt whose only runnable rows are
 * waiting on a pool asks the desk for an act nobody can take.
 *
 * **And only when the starts leave a slot free in a pool they used.** Run
 * `2026-09-27-noon` put it 28 times by 13:05 with all five `claude` slots busy.
 * The lane's `concurrency` of 5 equals that pool's, and the lane cap is tested
 * first, so the rows left behind were refused `at-the-lane-cap` — a slot wait
 * that the pool-wait reading above did not count. At 13:04:40 they were
 * refused `no-room` instead, which it did not count either. Either way the
 * start had filled the last slot. So the test is no longer which refusals the
 * pass left behind but what room its starts left: a free slot in the lane and
 * in the pool a row just took, the only pool a runnable row still has a use for.
 *
 * That makes it once per change of the runnable rows and the free slots. The
 * prompt only rides on a start, and a start takes its row out of the runnable
 * set, so two prompts never go out on the same pair; a tick where nothing
 * changes starts nothing and says nothing.
 */
function feedQueue(state: RunState, now: Instant): Decided {
  const room = headroomOf(state, now)
  const pass = select(state, now, room)
  const selected = pass.acts

  if (selected.commands.length > 0) {
    const feeding = aStartLeftRoom(state, pass) ? [wake('feed-queue')] : []
    return at('dispatching', {
      commands: [...selected.commands, ...feeding],
      events: selected.events,
    })
  }

  const asking: Command[] = []

  /**
   * §7 row 36. An empty queue and an unreadable one look the same from here and
   * are not the same thing, so the question is asked rather than answered.
   */
  const refilling = askingForWork(state, now)
  if (refilling && askAgain(state, 'queue-empty')) asking.push(wake('queue-empty'))

  /**
   * §6.5 — the wait is right, and a wait with no end is not. Bounded by
   * `askAgain` like every other question here: the predicate holds every tick
   * until the row leaves, so ungated it was put once a tick. The fold drops the
   * row when the rows waiting on the world change (`reduce`).
   */
  if (waitingOnSomethingTooLate(state, now) && askAgain(state, 'precondition-expired'))
    asking.push(wake('precondition-expired'))

  /**
   * Nothing runnable is `Reporting`, but only once nothing is running.
   * `Reporting` publishes the recap and the run is over; reaching it while
   * agents are still working would abandon live work, which is the one thing
   * §6.5 and §7 row 23 both refuse.
   */
  /**
   * **F-49 — and only once it is too late to ask.**
   *
   * *"we should not be writing a recap at 130 in the morning in any
   * circumstances."* An emptied queue more than `REFILL_MARGIN` from the
   * deadline is a request for work, not the end of a night, so the run stays
   * here: every tick re-reads the queue through `startWhatFits`, and the tick
   * the queue refills is the tick it dispatches. Under the margin it reports,
   * because a task that cannot finish is a *Still going* line and no result.
   *
   * This is one recap per run, written at the cutoff. Nothing here ends the
   * wait early and nothing here shortens it — the deadline does both.
   */
  /** A row kept back only by a usage limit starts at the reset, so a run holding one has work in hand. */
  const waitingOnALimit = pass.refused.some((row) => row.why === 'pool-usage-limited')

  /** Grounded, nothing is running and nothing may start — which is waiting, not an ending. */
  const next =
    state.running.length > 0
      ? 'dispatching'
      : refilling || grounded(state) || waitingOnHeldRows(state, now) || waitingOnALimit
        ? 'feed-queue'
        : 'reporting'

  return at(next, { commands: asking, events: selected.events })
}

/* ------------------------------------------------------------- reporting -- */

/**
 * `Reporting → Idle: recap published`.
 *
 * §6.6 — the daemon has no session and no account, so it cannot make an
 * artifact and must not pretend to. `publish` goes to the `Publisher` seam and
 * `build-recap` asks the agent to do what the daemon cannot.
 *
 * §7.3 puts `instruction-uncaptured` first, at the start of every recap run:
 * *was anything said about how the loop works that is not now in a tracked
 * file?* It is **a check, not a guarantee** — there is no signal a program can
 * read for it, which is why it is a question rather than a detection.
 */
/**
 * `Reporting → Idle: recap published`, and it now means published rather than
 * *asked for*.
 *
 * This used to reach `Idle` in the same tick it emitted the publish, so the
 * receipt could never arrive before the run ended. The first launchd run made
 * that concrete: it published locally at 16:09:32, ended seconds later, and the
 * link came back three minutes after `run.ended` — so the log records a recap
 * as `local-only` that was in fact published, and nothing was alive to correct
 * it.
 *
 * **The phase waits; the loop does not.** Every tick still runs, still observes,
 * still appends. What holds is this edge, and it holds for exactly two reasons:
 * the link arrived, or `recapWait` ran out. §6.6's rule is untouched — a recap
 * on disk is delivered, so running out of patience ends the run normally and is
 * not a fault.
 */
function reporting(state: RunState, now: Instant): Decided {
  const recap = state.recap

  /**
   * **Row 36 — a publish the last owner began and never heard back from.**
   *
   * The branch below publishes whenever `recap` is `null`, so a daemon killed
   * between the page and its receipt left a successor that published a second
   * page and, through the agent publisher, put a second `build-recap` turn to
   * the desk. The first page is most likely written, and the agent may still
   * write its receipt back, which arrives as a `recap.published` and ends the
   * wait by the ordinary road. So the successor waits out `recapWait` from
   * when the publish began, then ends with `recap.undelivered` naming why —
   * the run never learned where its recap went, and the morning should say
   * so rather than read as a clean handoff.
   *
   * Ahead of the refill edge, because a publish begun is the one recap per run
   * whether or not its receipt was logged.
   */
  const publishing = state.publishing ?? null
  if (recap === null && publishing !== null && publishing.interrupted) {
    if (since(now, publishing.at) < state.recapWait) return at('reporting')
    return at('idle', {
      commands: [],
      events: [
        {
          at: now,
          kind: 'recap.undelivered',
          recap: publishing.kind,
          attempts: state.asked['build-recap']?.asks ?? 0,
          lastReason:
            'the daemon that began publishing the recap was killed before it logged a receipt, and no receipt came back',
          origin: BY_THE_CORE,
          causedBy: null,
        },
      ],
    })
  }

  /**
   * **F-49 — a queue that refilled before the cutoff is work, not a recap.**
   *
   * `Workspace.readQueue` re-reads every tick and the daemon logged
   * `queue.edited` fourteen times between 01:38 and 01:40 on 25 August. That
   * half was right. What was missing is this edge: a run in `Reporting` read
   * every one of those edits and did nothing with them, so a night with five
   * ready tasks sat still until morning.
   *
   * It holds only **before** the publish, and `mayRefill` is the whole of the
   * condition — one recap per run means a run that has already written one does
   * not go back for more work, and a lane that does not refill ends on an empty
   * queue by design.
   */
  if (recap === null && mayRefill(state, now)) {
    const failed = behindFailedReviews(state, now)
    if (startable(state).some((t) => !failed.has(t.id))) return at('feed-queue')
  }

  /**
   * **Grounded before the recap was asked for: go back and wait.** `Settling`
   * handed the run here a tick before the file arrived, and asking now would
   * be the ending the grounding exists to prevent. Once the recap has been
   * asked for, the report is under way and a grounding does not recall it.
   */
  if (recap === null && grounded(state)) return at('settling')

  /**
   * Nothing published yet: ask for it, and stay to hear the answer.
   *
   * `instruction-uncaptured` is put once, like every other question, because
   * this branch runs again whenever a publish did not answer — a fault inside
   * one daemon, or a kill before `recap.publishing` — and the question had
   * usually landed the first time.
   */
  if (recap === null) {
    return at('reporting', {
      commands: [
        ...(askAgain(state, 'instruction-uncaptured') ? [wake('instruction-uncaptured')] : []),
        { kind: 'publish', recap: recapKindOf(state) },
        wake('build-recap'),
      ],
      events: [],
    })
  }

  /**
   * `build-recap` is the report itself, so a busy pane is a delivery race and
   * not the ordinary unanswered-prompt case. Keep asking until the report's
   * own wait expires, then record the loss as an ending event. The local
   * `publish` already happened before this ask and remains the hand-buildable
   * recap input even when no prompt reaches the pane.
   */
  if (!recap.delivered && !recap.answered && recapAskIsUndelivered(state)) {
    if (since(now, recap.at) >= state.recapWait) {
      return at('idle', {
        commands: [],
        events: [
          {
            at: now,
            kind: 'recap.undelivered',
            recap: recap.kind,
            attempts: state.asked['build-recap']?.asks ?? 0,
            lastReason: lastRecapReason(state),
            origin: BY_THE_CORE,
            causedBy: null,
          },
        ],
      })
    }

    return at('reporting', { commands: [wake('build-recap')], events: [] })
  }

  /**
   * **F-40 — the wait is for an answer, and a `local-only` receipt is one.**
   *
   * This read `recap.delivered`, which is true only of a link. So an agent that
   * published locally and said so — which §6.6 and the prompt both call a
   * success — left the run sitting for the full `recapWait` waiting for a link
   * it had just been told was not coming. The first probe run held ten minutes
   * past its own answer.
   *
   * `answered` is not set by the daemon's own fallback receipt, so a run whose
   * agent never replied still waits, which is what `recapWait` is for.
   */
  if (recap.delivered || recap.answered) return at('idle')

  /**
   * §6.6 — *a recap on disk that he can open is a delivered recap.* Waiting
   * longer for a link would trade a delivery problem for a run that will not
   * end, which is the worse mistake.
   */
  return since(now, recap.at) >= state.recapWait ? at('idle') : at('reporting')
}

/**
 * §5.3 names `RecapKind` and lists no members, so it stays a `string`: the
 * kinds this system has are its lane
 * names, and naming them here is what §12.5 forbids. So the run's own lane is
 * the kind, and a run that claimed none publishes under no kind at all.
 */
/**
 * F-35 — the run's own title, which is its lane when it was scheduled and the
 * name it was started under when it was not. This read `state.lane ?? ''`,
 * which is why two runs a day was the most the build could name.
 */
const recapKindOf = (state: RunState): RecapKind => state.title

/* ------------------------------------------------------------ recovering -- */

/**
 * `Recovering → Dispatching: agents adopted → 'orphan-adopted'` and
 * `Recovering → Settling: nothing left to adopt`.
 *
 * §7 row 8 — an orphan ran to $13.84 against a $7 budget because nothing was
 * counting it. Adoption puts the task back in `running` carrying the queue's
 * own `Task`, so its budget is inside `remainingCommitment` again and the next
 * tick reserves against it. That is what *"budget re-attached"* is: the
 * arithmetic of §5.9 applied to work the run had stopped counting.
 *
 * §6 draws adoption out of `Recovering` rather than out of `Dispatching`, which
 * is why M1-12 left `adopt` unemitted and it lands here.
 */
function recovering(state: RunState, now: Instant): Decided {
  const orphans = unadopted(state)
  if (orphans.length === 0) {
    /**
     * A stall is no ending. `Settling` leads a lane that does not refill to its
     * recap, so a row the pass cannot start yet stays with `Dispatching`, which
     * holds the run open for it.
     */
    const starts = new Set(startsIn(select(state, now, headroomOf(state, now)).acts))
    const kept = state.stopped === null && queueView(state).some(
      (q) => q.kind === 'pending' && !state.started.includes(q.task.id) && !starts.has(q.task.id),
    )
    return at(kept ? 'dispatching' : 'settling')
  }

  return at('dispatching', {
    commands: [
      ...orphans.map((o): Command => ({ kind: 'adopt', task: o.task.id, pane: o.pane })),
      wake('orphan-adopted'),
    ],
    events: [],
  })
}

/**
 * §7 row 1 — *"run id has no live owner; tasks unresolved; no `run.end`"* — as
 * the log alone witnesses it, and §7 rows 25, 28 and 33 beside it.
 *
 * A daemon that boots, replays a log holding `run.claimed` and `run.started`
 * with no `run.ended`, and then takes the claim itself has written a **second
 * `run.claimed` on the same run id**. The successor reading two claims with no
 * end between them is reading *the previous owner is gone*. A truncated final
 * line (§7 row 33) says the same thing from the other side — the writer died
 * mid-append — and reaches the same state and the same prompt.
 *
 * Both are read only while work is outstanding and unadopted, which is row 1's
 * *"tasks unresolved"*. With nothing to adopt there is nothing `Recovering`
 * could do, and a permanent fact about the log would send the run round the
 * same edge forever.
 *
 * The stall is read at the tail and nowhere else: the gap between the last two
 * events. That is the honest reading of *the machine slept* — an old gap in the
 * middle of the tail is history, and reading it would fire on every tick until
 * fifty events had pushed it out.
 */
function noLiveOwner(state: RunState, now: Instant, tick: Duration): PromptKind | null {
  if (theLoopWentQuiet(state, now, tick)) return 'loop-stalled'
  if (unadopted(state).length === 0) return null
  return state.claims > 1 || state.droppedTail ? 'loop-crashed' : null
}

/**
 * Work the run started, has not resolved, has not already taken back, and
 * **did not start itself**.
 *
 * The last clause is the one the simulated night found missing. `claims` and
 * `droppedTail` are permanent facts about a log, so without it every task
 * started after a recovery reads as an orphan for the rest of the run, and each
 * one draws a `orphan-adopted` prompt saying a dead predecessor left it. The run
 * still converges — a task is adopted once — but the prompt is a claim about the
 * world that is not true, and that is the failure class this design exists to
 * end.
 */
const unadopted = (state: RunState): RunState['running'] =>
  state.running.filter(
    (r) =>
      !state.adopted.includes(r.task.id) &&
      (state.claimedAt === null || r.since < state.claimedAt),
  )

/**
 * Two readings of the same fact, and both are needed.
 *
 * The tail gap is a daemon that was frozen and thawed: it kept its process, so
 * the silence is between its own last two events. A run that is only waiting
 * writes nothing for hours, so with fewer than two events since the daemon last
 * decided (`lookedAt`), the silence is the time since that decision instead.
 *
 * `sleptThrough` is the other half, and it is the likelier one: **a machine
 * that sleeps usually takes the daemon with it.** The successor's first two
 * events are milliseconds apart and the real gap sits one position back where
 * nothing can see it. F-15 has the boot path measure that gap before it appends
 * the claim, so this reads a recorded fact rather than an accident of ordering.
 */
function theLoopWentQuiet(state: RunState, now: Instant, tick: Duration): boolean {
  if (state.sleptThrough !== null && state.sleptThrough > tick) return true

  const before = state.recent.at(-2)?.at, last = state.recent.at(-1)?.at
  const [from, to] = state.lookedAt === undefined || (before !== undefined && before > state.lookedAt) ? [before, last] : [state.lookedAt, now]
  if (from === undefined || to === undefined) return false
  // With every row held at a usage limit nothing happens until the reset, so a silence inside a hold is no stall.
  const heldThroughIt = (state.limited ?? []).some((hold) => (hold.since ?? hold.until) <= to && hold.until >= from)
  return !heldThroughIt && since(to, from) > tick
}

/* -------------------------------------------------------------- degraded -- */

/**
 * `Degraded → Degraded: retry, backoff`, `Degraded → Dispatching: fault
 * cleared` and `Degraded → Escalating: retries exhausted, or fault is
 * unknown`.
 *
 * **It never gives up on its own.** The policy is `RECOVERY` in `fault.ts` and
 * is not re-derived here: `recoveryFor` says what the fault gets and `nextStep`
 * says whether this is another attempt or the handoff. §6.1 — *a known fault
 * retries; an unknown one escalates immediately*, because retrying a state
 * nobody modeled is what the nine failed heartbeat attempts did for eighty
 * minutes.
 *
 * The retry itself is the daemon re-attempting what faulted, and §5.3's
 * `Command` union has no member for *retry*. What leaves here during the
 * backoff is the **interval**: `hold-until` at the next attempt's instant, so a
 * backoff of twenty seconds is twenty seconds rather than every tick. The
 * instant is anchored on the last attempt rather than on `now`, so it does not
 * walk forward while the run waits.
 *
 * **What leaves here when the backoff ends is the re-attempt itself**, for the
 * one fault that has one. `reattemptFor` says which command re-tries a
 * condition and `decide` puts it in this tick's commands; the union already has
 * the member, because re-attempting a refused start is `start-task` and not a
 * new verb. Before this a retry emitted nothing at all, and the log of
 * 2026-09-12-midnight is what that reads like: six `fault.retried` over 113
 * seconds, each one saying it had waited, and an escalation about a condition
 * nothing had touched since it was raised.
 */
function degraded(
  state: RunState,
  now: Instant,
  recovery: Readonly<Record<FaultKind, Recovery>>,
): Decided {
  const standing = state.fault
  if (standing === null) return at('dispatching')

  const reread = stillStands(standing.fault, state, now)
  if (reread === false) {
    return at('dispatching', { commands: [], events: [{ at: now, kind: 'fault.cleared' }] })
  }

  /**
   * **A blocked task the run has since abandoned has no dialog left to answer.**
   *
   * `agent-blocked` has no probe, so `retest` cannot clear it and nothing
   * else did. On 23 September `luna-serverless-judgment` started into a Codex
   * update dialog (000000000210), its pane closed and the run abandoned it as
   * `pane-closed` forty-six seconds later (000000000227), and the fault stood
   * through all ten retries anyway. At 000000000433 the run paged a helper to
   * answer a dialog on a pane that no longer existed.
   *
   * The run's own record is the evidence, as it is for a refused start below:
   * an abandonment of the blocked task at or after the fault was raised, and
   * the task not running again since. A row that was started again and is
   * blocked now is a live dialog, and still escalates.
   *
   * **A blocked task that went on to write its sentinel is the same answer.**
   * On 25 September `tpl-work-vault-and-intake` stopped at an `rm` dialog and
   * was raised at 8274, then finished anyway: `sentinel.seen`, `lock.released`
   * and `agent.retired` at 8374-8376. The fault stood through ten backoffs and
   * escalated at 8545, 314 seconds after the retire, to a helper with pane
   * `(none)` who answered *"stale block, nothing to clear"*. `agent.retired`
   * folds nothing, and it needs to: `#retire` runs only after a sentinel or an
   * abandonment, so those two are every way an agent is retired.
   *
   * **And so is a pane the run took off the usage-limit menu.** On 27
   * September `amara-landmark-refit` was raised off `/rate-limit-options`
   * while the week read 99%, and escalated during the banked reset after
   * `pane.resumed_after_limit` had already put the pane back to work.
   */
  const why = endedSinceBlocked(standing, state)
  if (why !== null) {
    return at('dispatching', {
      commands: [],
      events: [{ at: now, kind: 'fault.cleared', why }],
    })
  }

  /**
   * **A re-attempt that landed clears the fault, and nothing else can clear
   * this one.**
   *
   * `retest` in the shell clears a fault whose condition it can go and look at,
   * and a refused start has none: the workspace is closed on the way out of
   * `ClaudeCodeHarness.start`, so there is no pane to find and no name to
   * resolve. What the run has instead is its own record of what happened next.
   * A task that is no longer waiting to start — it started, it resolved, it was
   * abandoned, the queue dropped it — is a refusal that has stopped being true,
   * and holding `Degraded` past that would spend the rest of the budget on a
   * task the run is already running.
   *
   * Ahead of the backoff test on purpose. The re-attempt is issued at the top
   * of a tick and takes up to `startupTimeout` to answer, so the tick that can
   * see it worked is the next one, and that tick is inside the next backoff.
   *
   * **And a row the run would no longer start is the same answer.** A retry
   * here puts a `start-task` out, and `Degraded` asks none of the questions
   * `startWhatFits` asks — so a re-attempt is the one start on this path that
   * could reach a pane past the window ceiling, past the week cap, past the
   * deadline or past a stop. Three attempts of up to `startupTimeout` is nine
   * minutes of a run spending, and the ceiling can close inside it. `wouldStart`
   * is the dispatcher's own rule rather than a second copy of it, and the fault
   * clears rather than the attempt being quietly skipped: `Dispatching` is the
   * layer that says `run.no_room` and names which of the reasons it was.
   */
  const reattempt = reattemptFor(standing.fault)
  if (reattempt !== null && !wouldStart(state, now, reattempt.task)) {
    return at('dispatching', { commands: [], events: [{ at: now, kind: 'fault.cleared' }] })
  }

  const step = nextStep(
    recoveryFor(standing.fault, recovery),
    standing.attempts.length,
    lastTouched(standing),
  )

  if (step.kind === 'escalate') return at('escalating', ask(standing.fault))

  const said = sayingSo(standing)
  const waiting = isBefore(now, step.at)

  if (waiting) {
    return at('degraded', {
      commands: [...said, { kind: 'hold-until', at: step.at, why: 'fault-backoff' }],
      events: [],
    })
  }

  /**
   * **The backoff is over, so this tick is an attempt, and it has to be
   * counted.** Without this event `attempts` never grows, `nextStep` reads zero
   * forever, and §6.1's *"retries exhausted, or fault is unknown → Escalating"*
   * is unreachable: a known fault retries for ever and never asks for help.
   *
   * M4-03 measured it — nine correctly paced sixty-second backoffs, twenty-one
   * faults raised, zero attempts recorded, and no escalation. That is the nine
   * failed heartbeat attempts of 23 August with the clock removed, which is the
   * exact failure this design was written against.
   */
  /**
   * **What the attempt says depends on what the attempt was.**
   *
   * Three shapes, and each says only what it did. A fault with a
   * `FaultReattempt` re-issues the thing that faulted, so the attempt is that
   * command going out in this tick's commands — the strongest of the three,
   * because the condition is re-tried rather than re-read. A fault with a
   * `FaultProbe` has been re-observed by the shell before this tick decided
   * anything, and reaching here at all means the probe was true — a false one
   * clears the fault in `#observe` and `standing` is `null` above. So that
   * attempt records a re-test that found the condition still there, which is a
   * fact. A fault with neither is still the oldest thing: a wait, and the run
   * trying again after it. Saying the same of all three would put a
   * measurement in the log where there was none.
   *
   * A re-attempt's `result` is written forward rather than claimed, because
   * `decide` is pure: the command has not run when this line is composed, and
   * a line saying what the start did would be a guess. What it did is the next
   * line about that task.
   */
  const probed = reread !== null || probeFor(standing.fault) !== null
  const restart = startsFor(state, now, reattempt)

  return at('degraded', {
    commands: [...said, ...restart.commands],
    events: [
      {
        at: now,
        origin: BY_THE_CORE,
        causedBy: null,
        kind: 'fault.retried',
        attempt: {
          at: now,
          what:
            reattempt !== null
              ? `started ${reattempt.task} again, attempt ${step.attempt}`
              : probed
                ? `re-tested the condition on backoff ${step.attempt}`
                : `waited out backoff ${step.attempt} and let the run try again`,
          result:
            reattempt !== null
              ? 'the start is out; a pane or this fault raised again is what it came to'
              : probed
                ? 'the condition still held'
                : 'the fault was still standing when the wait ended',
        },
      },
      ...restart.events,
    ],
  })
}

/**
 * **A fault the core can re-read for itself**, and whether it still holds.
 * `null` where it cannot, which is most of the table.
 *
 * `FaultProbe` is the shell re-testing a condition the core has no way to see
 * — a lock file, a harness that may be back. `status-line-unparseable` needs no
 * probe: `observe` appends a `window.read` on every tick, degraded ones
 * included, before `decide` runs, so the projection already holds a fresh
 * reading of every pane. What was missing was a retry that looked at it.
 * Without this, a roll that blanked every pane for forty seconds was waited out
 * for the whole budget and escalated anyway, with the pane painting normally
 * the whole time.
 *
 * Asked through `statusBarChanged`, the function that raised the fault, so the
 * raise and the clear are one rule read twice and cannot drift apart. And it
 * reads the log rather than a probe that leaves no trace, so a replay reaches
 * the same `fault.cleared` from the same `window.read`.
 */
function stillStands(fault: Fault, state: RunState, now: Instant): boolean | null {
  switch (fault.kind) {
    case 'status-line-unparseable':
      return statusBarChanged(state, now) !== null
    default:
      return null
  }
}

type Standing = NonNullable<RunState['fault']>

/**
 * Why the task an `agent-blocked` fault is about has no dialog left to answer,
 * or `null` when the fault is another kind, names no task, or the task is
 * running. `since` is when the standing condition was first raised, which is at
 * or before this agent's own raise, so the running check is what keeps a
 * restarted row's real dialog standing.
 *
 * A sentinel is read before an abandonment and needs no `since`: §5.2 has it
 * resolve the task whatever else was recorded, and the fold keeps only the
 * first sighting, so an earlier life of the row has no sentinel of its own to
 * be told apart from. The fault names one agent, so another task finishing
 * leaves it standing.
 *
 * A resume off the usage-limit menu is read before the running check, because
 * a resumed task never stopped running. It counts only at or after `since`: a
 * pane that came back and then stopped again is on a dialog raised since.
 */
function endedSinceBlocked(standing: Standing, state: RunState): string | null {
  if (standing.fault.kind !== 'agent-blocked') return null
  const agent = standing.fault.agent

  const back = (state.resumed ?? []).find(
    (r) => String(r.task) === agent && !isBefore(r.at, standing.since),
  )
  if (back !== undefined) {
    return `${agent} was resumed on ${back.pane} after the limit lifted, so there is no dialog left to answer`
  }

  if (state.running.some((r) => String(r.task.id) === agent)) return null

  const wrote = state.sentinels.find(
    (s) => String(s.task) === agent && s.unreadable === undefined,
  )
  if (wrote !== undefined) {
    const said = wrote.outcome === undefined ? '' : ` (${wrote.outcome})`
    return `${agent} wrote its sentinel${said} after it was found blocked, so there is no dialog left to answer`
  }

  const found = state.abandoned.filter(
    (a) => String(a.task) === agent && !isBefore(a.at, standing.since),
  )
  const gone = found[found.length - 1]
  if (gone === undefined) return null
  return `${gone.task} was abandoned (${gone.why}) after it was found blocked, so there is no dialog left to answer`
}

const lastTouched = (standing: Standing): Instant =>
  standing.attempts[standing.attempts.length - 1]?.at ?? standing.since

/**
 * §7's prompt column for the faults that retry: rows 18 and 30 for the harness,
 * row 29 for a failed append, and row 13 for a git index lock, which retries and
 * says nothing. Said once, on the first attempt — repeating it on every retry is
 * the heartbeat's own shape.
 *
 * Of the faults below it, all but `status-line-unparseable` escalate on the
 * first tick and are never retried, so their prompt is `Escalating`'s and not
 * this one.
 */
const WHILE_RETRYING: Readonly<Record<FaultKind, PromptKind | null>> = {
  'harness-unreachable': 'harness-unreachable',
  'workspace-locked': null,
  /**
   * Silent too, and for a plainer reason than row 13's: the whole point of the
   * wider ceiling is that a competing git is not worth telling anybody about.
   * If it outlasts thirty minutes the escalation says so.
   */
  'workspace-contended': null,
  'append-failed': 'harness-unreachable',
  'credentials-locked': null,
  'budget-exceeded': null,
  /**
   * The one that retries, and silent while it does. What it would say is *"the
   * window just rolled"*, which clears on its own within a minute, and saying it
   * five times a day would be noise. A bar that never comes back escalates.
   */
  'status-line-unparseable': null,
  'control-malformed': null,
  /**
   * Both of these are *"I am trying to tell you something and cannot"*, and
   * the prompt that would say so goes through the agent that is not listening.
   * So they retry in silence rather than announcing themselves into the same
   * wall — M4-02's loop, refused at the table rather than in a branch. What
   * makes them visible is `prompt.undelivered` (F-16) and the recap, not this.
   */
  'agent-busy': null,
  'agent-blocked': null,
  /**
   * Silent while it retries. The condition is a shell that has not finished
   * starting, and saying so on the first of six attempts would be noise about
   * something that usually clears on the second.
   */
  'agent-start-refused': null,
  /** Escalates on the first tick, so its prompt is `Escalating`'s and not this one. */
  'source-dead': null,
  /** The same: it never retries, so `Escalating` asks the only question there is. */
  'sentinel-unreadable': null,
  unknown: null,
}

function sayingSo(standing: Standing): readonly Command[] {
  if (standing.attempts.length > 0) return []
  const prompt = WHILE_RETRYING[standing.fault.kind]
  return prompt === null ? [] : [wake(prompt)]
}

/**
 * A `FaultReattempt` as the start that makes it, and nothing more — the
 * policy is `reattemptFor`'s and is not re-decided here. The start is the
 * dispatcher's own (`restartOf`), so a routed row carries its route and
 * records `routing.resolved` on a retry as on its first start.
 *
 * **One command, so one re-attempt a tick.** Two starts refused on one
 * dispatch tick leave one standing fault, because `reduce` replaces a fault of
 * the same kind rather than keeping both, so what comes back here is the row
 * that was refused last. The other is untouched — no `task.started` was
 * appended for it, so `startable` still has it — and `Dispatching` starts it
 * again on a later tick, after this one has cleared. That is the stagger: the
 * two refused starts of 12 September are re-issued one at a time, a tick
 * apart, rather than back to back into the machine that just refused them.
 */
function startsFor(
  state: RunState,
  now: Instant,
  reattempt: FaultReattempt | null,
): { readonly commands: readonly Command[]; readonly events: readonly EventDraft[] } {
  return reattempt === null ? { commands: [], events: [] } : restartOf(state, now, reattempt.task)
}

/* ------------------------------------------------------------ escalating -- */

/**
 * `Escalating → Dispatching: she returned commands` and `Escalating → Stuck:
 * she could not recover`.
 *
 * §6.2 — the answer does not come back on the prompt. `prompt` returns when a
 * prompt was accepted, not when it was answered, so the answer arrives as a
 * file through the `Control` seam and reaches the core as an event. **She
 * cannot mutate state directly — she proposes, the daemon accepts or rejects,
 * and the log records both**, which is what keeps inference inside the
 * guarantees rather than beside them. So this arm reads `recovery.accepted`,
 * `recovery.rejected` and `recovery.stuck` out of the state and invents none of
 * them.
 *
 * §12.5 — *a hotfix is commands and configuration, never code.* There is no
 * path here that treats a code change as recoverable, and there cannot be one:
 * §5.3's `Command` union cannot express a code change. A recovery that needs
 * one comes back as `stuck`, the run is `Stuck`, the recap leads with it and the
 * fix is a pull request in the morning.
 */
function escalating(state: RunState, now: Instant): Decided {
  /**
   * **A stop ends an escalating run once nothing runs**, as it ends a hold. An
   * escalation waits for an answer, and a stop is not one: before this line a run
   * stopped while escalating waited for an answer that, for a fault nobody had
   * opened a record for, could never land, and its daemon never exited.
   * `fault.cleared` rides with it so the settling run does not fall back to
   * `degraded` on the standing fault.
   */
  if (state.stopped !== null && state.running.length === 0) {
    return at('settling', { commands: [], events: [{ at: now, kind: 'fault.cleared' }] })
  }
  const open = state.escalation
  /** Escalating with no ask on record: ask. Nothing else can move the run. */
  if (open === null) return at('escalating', ask(state.fault?.fault ?? null))

  const answers = open.answers.filter(isValid)
  const ignored = laterAnswers(answers, now)
  const answer = answers[0]

  if (answer === undefined) return unanswered(state, open, state.fault?.fault ?? null, now)

  if (answer.kind === 'stuck') return at('stuck', { commands: [], events: ignored })

  /**
   * §6.3 — *"a hotfix, now: the commands she returned, run immediately so the
   * night continues."* They leave through the same path everything else leaves
   * through, and the log already records who steered them (`origin: agent` on
   * `recovery.accepted`).
   *
   * `fault.cleared` rides with them because the fault is what the recovery
   * answered. Without it `Dispatching → Degraded: fault` fires on the next tick
   * and swallows the recovery whole.
   */
  return at('dispatching', {
    commands: answer.commands,
    events: [...ignored, { at: now, kind: 'fault.cleared' }],
  })
}

/**
 * §6.2 — `Escalating` asks for a recovery, and **asks the right question**.
 *
 * Until F-07 this emitted `recover-unknown-state` for every escalation, whatever
 * had broken. That is the correct question for a condition nobody modeled and
 * the wrong one for four that are modeled precisely — and it is why four of
 * §5.3's eighteen prompts had templates and no producer. Asking *what is this?*
 * about a locked credential vault wastes the one turn the escalation buys.
 *
 * The default stays `recover-unknown-state`, and it stays the answer for
 * anything not named here. Adding a fault kind without a thought about which
 * question it asks lands on the honest generic one rather than on silence.
 */
const ASKS: Readonly<Partial<Record<FaultKind, PromptKind>>> = {
  'source-dead': 'source-failed',
  'credentials-locked': 'credentials-locked',
  'budget-exceeded': 'budget-exceeded',
  'agent-blocked': 'agent-blocked',
}

const askFor = (fault: Fault | null): PromptKind =>
  (fault === null ? undefined : ASKS[fault.kind]) ?? 'recover-unknown-state'

/**
 * **Every prompt that is an escalation's question, and no others.**
 *
 * `askFor` is the only producer of these, so this is its range: the generic
 * question plus the four `ASKS` names above. The daemon needs the set rather
 * than the mapping, because it has a prompt kind in hand and has to know
 * whether delivering it opens an escalation. Testing only for
 * `recover-unknown-state` left four other faults asking a question that no escalation
 * record belonged to: never capped by `RESEND_CAP`, re-offered by `escalating`
 * on every tick, and — because `escalating` reads answers off the open
 * escalation and there was none — unanswerable.
 *
 * A kind added to `ASKS` lands here on its own. That is the point of deriving
 * it rather than writing the list twice.
 */
export const ESCALATION_ASKS: ReadonlySet<PromptKind> = new Set<PromptKind>([
  'recover-unknown-state',
  ...Object.values(ASKS),
])

const ask = (fault: Fault | null = null): Acts => ({
  commands: [wake(askFor(fault))],
  events: [],
})

/**
 * §7 row 40 — a control file that will not parse is `control-malformed`, which
 * escalates and is **re-asked once**. The re-ask is counted, so a second
 * malformed answer to the same escalation reaches `Stuck` rather than looping.
 *
 * With nothing malformed and nothing valid, the run waits: she has been asked
 * and has not answered yet, and §6.1 has no reading under which giving up on
 * her is the right move.
 */
function unanswered(state: RunState, open: Escalation, fault: Fault | null, now: Instant): Decided {
  if (now >= open.since + UNANSWERED_ESCALATION_TIMEOUT) {
    return at('stuck', {
      commands: [],
      events: [{
        at: now,
        kind: 'run.ended',
        outcome: `unanswered-escalation:${open.prompt}`,
        origin: { kind: 'core', rule: UNANSWERED_TIMEOUT_RULE },
        causedBy: null,
      }],
    })
  }
  if (open.malformed >= 2) return at('stuck')
  /**
   * **F-52 — an escalation nobody received is still outstanding.**
   *
   * `asks` counts what the run *decided* to ask, and `fault.escalated` is
   * appended when it decides rather than when the prompt lands, on purpose:
   * an answer that arrives through `Control` needs an
   * escalation to belong to. The cost was here. One ask that failed to deliver
   * made `malformed >= asks` false for ever, so the run sat in `Escalating`
   * waiting on an answer to a question nobody had heard — the
   * `harness-unreachable` escalation of 26 August, put once, delivered never,
   * and never put again.
   *
   * Re-offering it is the same act as the malformed re-ask beside it and is
   * capped the same way. The predicate is live: this runs only while the
   * escalation is still open and still unanswered.
   */
  const undelivered = askAgain(state, open.prompt) && (state.asked[open.prompt]?.asks ?? 0) > 0
  /**
   * The question put again is the question that was put — `open.prompt`, not
   * `askFor(fault)`. The fault that opened this escalation may have been
   * cleared or replaced since, and re-offering an undelivered ask is one
   * delivery of one question rather than a fresh look at what is wrong.
   */
  if (undelivered) return at('escalating', { commands: [wake(open.prompt)], events: [] })
  return at('escalating', open.malformed >= open.asks ? ask(fault) : NOTHING)
}

/**
 * §7 row 41 — *both appended; the first valid one wins.* A rejected proposal is
 * in the record and is not an answer, which is what makes *valid* mean
 * something.
 */
type ValidAnswer = Extract<EscalationAnswer, { readonly kind: 'recovered' | 'stuck' }>

const isValid = (a: EscalationAnswer): a is ValidAnswer => a.kind !== 'rejected'

/** §7 row 41's second half — the ones that did not win are recorded as ignored. */
const laterAnswers = (answers: readonly ValidAnswer[], now: Instant): readonly EventDraft[] =>
  answers.slice(1).map((a) => ({
    at: now,
    origin: FIRST_VALID,
    causedBy: null,
    kind: 'recovery.rejected' as const,
    detail: `ignored: a ${a.kind} answer arrived after the escalation was already answered`,
  }))

/* ----------------------------------------------------------------- stuck -- */

/**
 * `Stuck → Reporting: the recap leads with it`.
 *
 * §6 rule 4 — **`Stuck` is rare and expensive.** Reaching it means the
 * deterministic core failed *and* inference failed, so every arrival is a defect
 * in the model. Nothing is retried here and nothing is asked again: the run goes
 * to `Reporting`, which leads with it, and §6.3 files the `ProposedTransition`
 * that stops it needing inference next time.
 */
const stuck = (): Decided => at('reporting')

/* ------------------------------------------------------------- the rules -- */

/**
 * **The window every start is sized against** — `headroom`, except that a
 * blank bar while `justRolled` holds reads as the fresh window it is.
 *
 * Exported so the prompt's `windowLeft` asks the same question of the same
 * state and cannot offer room this refuses, or call unknown a window this
 * has sized.
 */
export function headroomOf(state: RunState, now: Instant): Headroom {
  const room = headroom(
    state.readings,
    state.rate,
    now,
    state.zone,
    state.ceiling,
    state.windowHigh ?? null,
  )
  const first = state.readings[0]
  if (room.kind !== 'unknown' || room.why !== 'unparseable' || first === undefined) return room
  const starts = state.running.filter((r) => paintsTheStatusLine(r, state)).map((r) => r.since)
  if (!justRolled(state.windowReset ?? null, now, starts)) return room
  return freshWindow(first.source, state.rate, now, state.ceiling)
}

/**
 * **Whether a running row can paint the status line** — whether it spends the
 * Claude window the five-hour figure is read off. A row in another pool paints
 * no Claude `5h` segment at all.
 */
const paintsTheStatusLine = (running: RunState['running'][number], state: RunState): boolean =>
  spendsTheClaudeWindow(runningPool(running, state), state)

/**
 * §7 row 21. The hold runs to the reset the reading itself carries, and she is
 * woken so the window is not simply slept through.
 *
 * **Once per hold, across a kill (row 36).** F-12 speaks before it sleeps, so
 * `window-exhausted` is put before `run.held` is written, and a successor over
 * a log killed in that gap is in `holding` with no instant to hold to. It
 * reads the full window again and holds again, and this said the prompt with
 * every hold — a second whole-context turn at the desk for one full window.
 * `askAgain` is what knows it went: `prompt.sent`, or a `prompt.putting` the
 * claim reads as landed. `run.held` drops the row, so the next hold says it
 * again.
 */
function hold(state: RunState, until: Instant): Acts {
  return {
    commands: [
      { kind: 'hold-until', at: until, why: 'window-full' },
      ...(askAgain(state, 'window-exhausted') ? [wake('window-exhausted')] : []),
    ],
    events: [],
  }
}

/**
 * **A full Claude window holds the run, and a row bound elsewhere still starts
 * on the way in.**
 *
 * The hold is the daemon sleeping to the reset, and it held every row in the
 * queue, so a Codex row waited out a Claude window it would never have spent.
 * The pass before the hold is the ordinary one against a room of `none`: a
 * Claude row is refused `no-room` there as before, and a row whose link runs
 * elsewhere is sized against its own pool. A pass that starts nothing is the
 * hold exactly as it was, with nothing new in the log.
 */
function holdTheClaudeWindow(
  state: RunState,
  now: Instant,
  room: Extract<Headroom, { readonly kind: 'full' }>,
): Decided {
  const held = hold(state, room.until)
  const elsewhere = startWhatFits(state, now, room)
  if (elsewhere.commands.length === 0) return at('holding', held)
  return at('holding', {
    commands: [...elsewhere.commands, ...held.commands],
    events: elsewhere.events,
  })
}

/**
 * What may still be started. A task that has started, resolved or been
 * abandoned is none of the run's business twice — §5.2's requeue resurrection
 * is what happens when it is.
 *
 * **A held row is not startable either**, until its hold lifts. Proposed, it
 * would take a seat every tick that the daemon then declines to fill, and a
 * one-seat lane would refuse every row behind it for want of room all night.
 */
function startable(state: RunState): readonly Task[] {
  const held = new Set((state.heldRows ?? []).map((h) => h.task))
  return queueView(state).flatMap((q) =>
    q.kind === 'pending' && !state.started.includes(q.task.id) && !held.has(q.task.id)
      ? [q.task]
      : [],
  )
}

/**
 * **Would `Dispatching` start this row on this tick?** Asked of the dispatcher's
 * own two functions — `startable` for whether the row is still waiting, and
 * `refusalFor` for whether the run may have it — so there is one rule about what
 * may start rather than a second one living in `Degraded`.
 *
 * The lock table is `state.locks` unchanged, which is right here and would be
 * wrong inside `startWhatFits`: that function grants locks as it walks and has
 * to hold each grant against the rest of its own pass. This considers one row
 * and grants nothing.
 */
function wouldStart(state: RunState, now: Instant, task: TaskId): boolean {
  const row = startable(state).find((t) => t.id === task)
  if (row === undefined) return false

  const room = freeRoom(headroomOf(state, now), claudeCommitment(state))
  return (
    refusalFor(row, state, now, room, state.running.length, state.locks, poolUsesFor(state)) ===
    null
  )
}

/**
 * §6.5 as M1-12 read it: a task may start only if `now + task.minutes` is at or
 * before the deadline. So the deadline closes the queue when every task still
 * waiting fails that test, and an empty queue is not the deadline's doing.
 */
function deadlineClosesTheQueue(state: RunState, now: Instant): boolean {
  // A disk-held row is waiting too: when none of them can finish, the queue is closed.
  const pending = [...startable(state), ...resumableHeldRows(state)]
  return pending.length > 0 && pending.every((t) => pastDeadline(state, addTo(now, plannedMinutes(t))))
}

/** A task that says what it is waiting for, rather than the ordinary `always`. */
const waitsOnTheWorld = (task: Task): boolean =>
  task.preconditions !== undefined && task.preconditions.some((p) => p.kind !== 'always')

/**
 * §6.5's edge — *a Source unblocked a precondition* — as far as `RunState`
 * witnesses it: a task that was waiting on the world, whose preconditions the
 * world has now met, and which the run could start this instant. The last
 * clause is what keeps the edge from firing every tick against work that still
 * cannot run.
 *
 * **Could start means the pass would start it**, not that it fits when tested
 * alone. Run `2026-09-27-noon` held `amara-curls-and-eye-corner` from 11:07,
 * when `amara-body-rig` finished and met its `after`, to 13:15, queued behind
 * rows the pass reached first. Every retirement freed one `claude` slot, the
 * row fit that slot on its own, and the run went to `FeedQueue`, whose pass
 * gave the slot to an earlier row and refused this one `at-the-lane-cap`. It
 * stayed pending, so the edge fired again at the next retirement.
 */
function unblockedByTheWorld(state: RunState, now: Instant, window: Headroom): readonly Task[] {
  const starts = new Set(startsIn(select(state, now, window).acts))
  return startable(state).filter((t) => waitsOnTheWorld(t) && starts.has(t.id))
}

const startsIn = (acts: Acts): readonly TaskId[] =>
  acts.commands.flatMap((c) => (c.kind === 'start-task' ? [c.task] : []))

/**
 * §6.5 — *"a wait with no end is not right"*. A task still waiting on the world
 * that could no longer finish before the deadline even if the world answered
 * now is a wait that has expired, and she is asked to unblock it or take it out
 * of the run.
 */
function waitingOnSomethingTooLate(state: RunState, now: Instant): boolean {
  return startable(state).some(
    (t) =>
      preconditionsOf(t).some((p) => !preconditionMet(p, state.world, now)) &&
      pastDeadline(state, addTo(now, plannedMinutes(t))),
  )
}

/** Curried, because `remainingCommitment` takes a getter. The lookup is `event`'s. */
const spendOf =
  (state: RunState) =>
  (task: TaskId): Spend =>
    spendFor(state, task)

/**
 * **Reserve before you spend.** `freeRoom` takes the outstanding commitment off
 * the headroom, because what is running is already spent (§5.9), and each task
 * started in this tick joins that commitment before the next is considered.
 * This is the rule that got 23 August right and the old design lost.
 *
 * §5.9 again: *"and log the refusal"*. Every task considered and refused emits
 * `run.no_room` carrying the task, the refusal, the headroom, the committed
 * figure and the shortfall. Appendix A checkpoint 1 is a lock refusal and still
 * expects the event, so it is about the refusal rather than only about money,
 * and the arithmetic rides along so the log says both causes.
 *
 * `refusalFor` already named the cause and this used to throw the name away,
 * which left `shortfall` as the only thing on the event — so a deadline and a
 * held lock both logged as a shortfall of nothing. It is carried now.
 *
 * **Drafted when the reason is new** (`refusalEvents`): a row refused for the
 * same reason as last tick gets no `run.no_room`. When nothing is running and
 * the money refused what is left, `dispatchFrom` writes what this pass drafted
 * beside `run.nothing_fits`, and drops it on the ticks that repeat the
 * standstill (§7 row 21a).
 */
function startWhatFits(state: RunState, now: Instant, window: Headroom): Acts {
  return select(state, now, window).acts
}

/**
 * What one pass over the queue started, and **what it refused and why**.
 *
 * The refusals were only ever drafts on their way to the log, and a caller
 * that wanted to know whether the pass had refused everything for money would
 * have had to read its own events back. `standstillIn` wants exactly that, so
 * the pass says it directly.
 *
 * `running` and `usedPools` are the lane and its pools **after** the pass's
 * own starts, so a caller can ask what those starts left free.
 */
type Selection = {
  readonly acts: Acts
  readonly refused: readonly { readonly task: Task; readonly why: Refusal }[]
  readonly running: number
  readonly usedPools: ReadonlyMap<string, number>
}

function select(state: RunState, now: Instant, window: Headroom): Selection {
  const commands: Command[] = []
  const events: EventDraft[] = []
  const refused: { readonly task: Task; readonly why: Refusal }[] = []

  let committed = claudeCommitment(state)
  let running = state.running.length

  /**
   * **A lock granted in this pass is held against the rest of it.**
   *
   * The money and the head count were already threaded forward — `committed`
   * grows by each budget, `running` by one — and `state.locks` was passed to
   * every candidate unchanged, because the reducer only learns of a lock when
   * the daemon appends `lock.taken` after executing the command. So a lock free
   * at the top of a tick stayed free for the whole tick, and `concurrency` was
   * the only thing bounding how many tasks took it.
   *
   * Measured on `2026-08-29-noon`: three `lock.taken` lines on one lock at
   * 16:15:04Z, three agents in one repository, and 232 correct `lock-held`
   * refusals on later ticks saying the lock worked. It is the same shape as the
   * reservation bug — checked once, spent many times — and this is the same
   * answer: reserve it here, where the granting happens.
   */
  const held: LockHold[] = [...state.locks]
  const usedPools = poolsInUse(state)

  /**
   * **One start per id per tick**, found by the property suite rather than by
   * a case: `fc` generated a queue holding two tasks called `#` and `decide`
   * emitted `start-task #` twice.
   *
   * A task id is an agent name (§13.1), so two starts for one id is the daemon
   * manufacturing §7 row 32 — two panes answering to the same name — out of
   * nothing but a queue file with a repeated id. `applyEdit` refuses to create
   * that with `already-queued`, and a hand-written queue file has nothing
   * stopping it. F-11 re-reads the queue during a run, which gives that file
   * more chances to be read, not fewer.
   *
   * Kept here rather than in `readQueue` because this is the layer that must
   * hold whatever the queue says: `decide` is total, and a duplicate id is a
   * state it has to be right about rather than one it may assume away.
   */
  const claimed = new Set<TaskId>()

  const setAside = new Set(state.admissionRefused ?? [])

  for (const task of startable(state)) {
    if (claimed.has(task.id) || setAside.has(task.id)) continue
    const room = freeRoom(window, committed)

    const admission = runnerAdmissionFor(task, state, now, usedPools, room)
    const refusal = refusalFor(task, state, now, room, running, held, usedPools)
    if (refusal !== null) {
      events.push(...refusalEvents({ task, state, now, window, committed, room, admission, refusal }))
      refused.push({ task, why: refusal.why })
      continue
    }

    for (const fall of admission.falls) {
      events.push(fallEventFor(task.id, fall, now, state.taskKind ?? 'claude'))
    }
    const dispatch = dispatchTask(task, state, admission, now)
    commands.push(dispatch.command)
    events.push(...dispatch.events)
    claimed.add(task.id)
    if (spendsTheClaudeWindow(poolAt(task, state, admission.chainIndex), state)) {
      committed = plusDollars(committed, task.budget)
    }
    running += 1
    if (admission.kind === 'ready') reservePool(usedPools, state, admission.pool)
    if (task.lock !== null) held.push({ lock: task.lock, by: task.id })
  }

  return { acts: { commands, events }, refused, running, usedPools }
}

/** One more seat taken in `pool` and in every pool above it. */
function reservePool(usedPools: Map<string, number>, state: RunState, pool: string): void {
  if (state.pools === undefined) return
  for (const name of [pool, ...ancestorPools(pool, state.pools)]) {
    usedPools.set(name, poolUsage(usedPools, name) + 1)
  }
}

/** The seats the tasks already running hold, pool by pool, before the pass starts anything. */
function poolsInUse(state: RunState): Map<string, number> {
  const usedPools = new Map<string, number>()
  for (const running of state.running) {
    const chain = pinnedChainFor(
      running.task,
      state.taskAgents,
      state.taskKind ?? 'claude',
      state.pools,
    )
    const chosen = chain[running.chainIndex ?? 0] ?? {}
    reservePool(usedPools, state, running.pool ?? poolFor(chosen, state.taskKind ?? 'claude'))
  }
  return usedPools
}

/**
 * What a refusal writes: the falls that led to the refusing pool, the wait in
 * it if the chain is waiting, and the `run.no_room` that names the cause, **if
 * it is not the cause the row was last refused for** (`refusalKey`). The row's
 * reason is news once; ticks that repeat it write no `run.no_room`.
 */
function refusalEvents(refused: {
  readonly task: Task
  readonly state: RunState
  readonly now: Instant
  readonly window: Headroom
  readonly committed: Dollars
  readonly room: ReturnType<typeof freeRoom>
  readonly admission: RunnerAdmission
  readonly refusal: NonNullable<ReturnType<typeof refusalFor>>
}): EventDraft[] {
  const { task, state, now, window, committed, room, admission, refusal } = refused
  const events: EventDraft[] = []
  for (const fall of refusal.pool === undefined ? [] : admission.falls) {
    events.push(fallEventFor(task.id, fall, now, state.taskKind ?? 'claude'))
  }
  if (refusal.pool !== undefined && admission.kind === 'waiting') {
    events.push({
      at: now,
      origin: BY_THE_CORE,
      causedBy: null,
      kind: 'runner.waited',
      task: task.id,
      pool: admission.pool,
      chainIndex: admission.chainIndex,
      since: admission.since,
      waitedSeconds: admission.waitedSeconds,
    })
  }
  // Said when the row's reason changes, not on each tick that repeats it.
  const said = (state.noRoom ?? []).find((row) => row.task === task.id)
  if (said?.key === refusalKey(refusal)) return events
  events.push({
    at: now,
    origin: BY_THE_CORE,
    causedBy: null,
    kind: 'run.no_room',
    task: task.id,
    why: refusal.why,
    headroom: window,
    committed,
    shortfall: roomShortfall(room, task, whenFor(state, now)),
    holder: refusal.holder,
    ...(refusal.detail === undefined ? {} : { detail: refusal.detail }),
    ...(refusal.pool === undefined ? {} : { pool: refusal.pool }),
    ...(refusal.overdrawnBy === undefined ? {} : { overdrawnBy: refusal.overdrawnBy }),
    ...(refusal.heldBy === undefined ? {} : { heldBy: refusal.heldBy }),
  })
  return events
}

/** The start, carrying its pool placement and resolved route when present. */
function startCommand(
  task: Task,
  state: RunState,
  admission: RunnerAdmission,
  routing: DispatchRouting | undefined,
): Command {
  return {
    kind: 'start-task',
    task: task.id,
    ...(routing === undefined ? {} : { routing }),
    ...((state.pools === undefined && admission.falls.length === 0) ||
    admission.kind !== 'ready'
      ? {}
      : {
          pool: admission.pool,
          chainIndex: admission.chainIndex,
          waitedSeconds: admission.waitedSeconds,
        }),
  }
}

/**
 * **The command and event for one admitted row, from the link admission
 * chose.** Ordinary dispatch and a recovered failed start both come through
 * here, so every start of a routed row carries its route and records it in the
 * same tick.
 */
function dispatchTask(
  task: Task,
  state: RunState,
  admission: RunnerAdmission,
  now: Instant,
): { readonly command: Command; readonly events: readonly EventDraft[] } {
  const routing = routingAtLink(task, state, admission.chainIndex)
  const events: EventDraft[] =
    routing === undefined ? [] : [{ at: now, kind: 'routing.resolved', task: task.id, ...routing }]
  return { command: startCommand(task, state, admission, routing), events }
}

/**
 * **The route a start records: the admitted link's model and effort, and the
 * layer that chose them.**
 *
 * Read off the same pinned chain admission walked, at the same `chainIndex`,
 * so the record cannot name a family the start does not use. A row's routing
 * override already shaped that chain before admission, and a row, class or
 * default `agent` that outranks the route is named as the source rather than
 * passed off as the table's. A link past the first is a runner fallback and
 * carries its index; it is never a step-up.
 */
export function routingAtLink(
  task: Task,
  state: RunState,
  chainIndex: number,
): DispatchRouting | undefined {
  if (task.workKind === undefined) return undefined
  const selection = selectRoute(
    {
      workKind: task.workKind,
      ...(task.routingOverride === undefined ? {} : { override: task.routingOverride }),
    },
    routingTable,
  )
  const link = pinnedLinksFor(task, state.taskAgents, state.taskKind ?? 'claude', state.pools)[
    chainIndex
  ]
  if (selection === undefined || link === undefined) return undefined
  const reviewer = reviewerFor(task, state)
  if (reviewer?.kind === 'chosen') {
    return {
      workKind: task.workKind,
      model: reviewer.model,
      effort: link.agent.effort ?? selection.effort,
      source: 'override',
      ...(chainIndex > 0 ? { chainIndex } : {}),
    }
  }
  return {
    workKind: task.workKind,
    model: link.agent.model ?? selection.family,
    effort: link.agent.effort ?? selection.effort,
    source: link.source ?? selection.source,
    ...(chainIndex > 0 ? { chainIndex } : {}),
  }
}

/**
 * **The reviewer a `review` row starts on, or why it has none.** The author's
 * model is ranked in `reviewTiers` and the reviewer is the next tier above it.
 * The tier beats the table, the class and the row's `agent`: independence is
 * the point of a review, so no other layer may name a model at or below the
 * author. `null` for every other work kind.
 */
const reviewerFor = (task: Task, state: RunState) =>
  task.workKind === 'review' ? reviewerAbove(task.authorModel, state.reviewTiers) : null

/** Whether the row names a blocked model in its own `agent`, or its reviewer is one. */
const modelBlockedFor = (task: Task, state: RunState): boolean => {
  if (blockedModelNamedBy(task, state.taskAgents) !== null) return true
  const reviewer = reviewerFor(task, state)
  return reviewer?.kind === 'chosen' && whyModelBlocked(reviewer.model, state.taskAgents?.blocked) !== null
}

/**
 * **Whether a `review` row has no admissible reviewer.** The row has none above
 * its author, or the reviewer's model replaces the model of whichever link
 * admission takes and a link of the pinned chain cannot start it — a Claude
 * reviewer on a Codex link, or the reverse, is a pane the provider refuses.
 */
const reviewTierRefuses = (task: Task, state: RunState, fallbackKind: string): boolean => {
  const reviewer = reviewerFor(task, state)
  if (reviewer === null) return false
  if (reviewer.kind === 'refused') return true
  const named = { model: reviewer.model }
  if (whyWorkKindForbids(task, named) !== null) return true
  return pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools).some(
    (link) =>
      whyLinkCannotRun({ ...link, model: reviewer.model }, fallbackKind) !== null ||
      // An arm or env file vouches for the link's own model only; a model nobody wrote on it is unchecked.
      ((link.arm !== undefined || link.envFile !== undefined) && link.model !== reviewer.model),
  )
}

/**
 * **A recovered failed start, as `dispatchTask` makes it.** `wouldStart` has
 * already said the row would start, so its admission walks the chain the
 * dispatcher would, and the start carries the same route and record.
 */
function restartOf(
  state: RunState,
  now: Instant,
  id: TaskId,
): { readonly commands: readonly Command[]; readonly events: readonly EventDraft[] } {
  const row = startable(state).find((t) => t.id === id)
  if (row === undefined) return { commands: [{ kind: 'start-task', task: id }], events: [] }
  const room = freeRoom(headroomOf(state, now), claudeCommitment(state))
  const dispatch = dispatchTask(row, state, runnerAdmissionFor(row, state, now, poolUsesFor(state), room), now)
  return { commands: [dispatch.command], events: dispatch.events }
}

/* ---------------------------------------------------------- nothing fits -- */

/** §5.6 — the standstill steering, named so the log says which rule it was. */
const BY_THE_STANDSTILL: Origin = { kind: 'core', rule: ruleId('nothing-fits-is-said-once') }

/**
 * **There is room, and no remaining row fits in it** — or `null`, which is
 * every other state a run can be in.
 *
 * Four things have to be true together, and each is what separates this from
 * a state that already has a name or will clear by itself:
 *
 * - **The window has room.** A full one is `Holding` and `window-exhausted`,
 *   and an unreadable one proceeds rather than refusing (§5.1), so neither
 *   refuses a row for money.
 * - **Nothing is running.** A running task's reservation comes back when it
 *   finishes, so a refusal made against it is a row waiting its turn. With
 *   nothing running there is no commitment to wait out, and the only things
 *   that change the answer are the window rolling or a row changing.
 * - **Nothing was started.** A pass that started one row is a run moving.
 * - **At least one row was refused for money.** Rows refused for something
 *   else — a precondition, a lock — are waiting on the world or on another
 *   row, and they are listed nowhere here.
 *
 * Two states that look like it are excluded because something else is
 * already the reason and naming the room would name the wrong one: a queue
 * the deadline or a stop has closed goes to `Settling` on its own, and a week
 * spent past its cap refuses every row whatever the room holds.
 */
function standstillIn(
  state: RunState,
  now: Instant,
  window: Headroom,
  chosen: Selection,
): NothingFitsTheRoom | null {
  if (window.kind !== 'room') return null
  if (state.running.length > 0) return null
  if (chosen.acts.commands.length > 0) return null
  if (queueClosed(state, now)) return null
  if (overWeekCap(state, now)) return null

  const short = chosen.refused.filter((r) => r.why === 'no-room').map((r) => r.task)
  const cheapest = short.reduce<Task | null>(
    (best, t) => (best === null || t.budget < best.budget ? t : best),
    null,
  )
  if (cheapest === null) return null

  return {
    by: 'the-room',
    headroom: window.dollars,
    cheapest: { task: cheapest.id, ask: cheapest.budget },
    rolls: window.until,
    fresh: window.afterReset,
    verdict: verdictFor(cheapest, window, state.deadline),
    rows: short.map((t) => ({ task: t.id, ask: t.budget })),
  }
}

/**
 * **A seat is free, and no row that could take it finishes before the cutoff**
 * — or `null`. `NothingFitsTheCutoff` has the night that wanted it.
 *
 * §6.5: a task may start only if `now + minutes` is at or before the deadline,
 * and `refusalFor` says `past-the-deadline` of a row only once its
 * preconditions, its lock and the room have all passed. So a pass that
 * refused a row for the cutoff and started nothing has, in that row, work that
 * would run but for its length. Five things have to hold with it:
 *
 * - **The room is not already the reason.** `standstillIn` is asked first, so
 *   a run the money has stopped says that, and says it the way it always has.
 * - **A seat is free** — `aSeatStandsFree`. A full lane or full pools would
 *   not start a shorter row either, so naming the cutoff would be beside the
 *   point.
 * - **Nothing was started.** A pass that started a row is a run moving.
 * - **No row is merely waiting** — `someRowIsMerelyWaiting`, the rule that
 *   keeps `queue-empty` quiet. A row behind a running task, or behind a pool
 *   that will free, takes the seat without anybody's help.
 * - **Neither a stop nor a grounding holds the run.** Each refuses every row
 *   first, so neither reaches here; the lines say so rather than rely on it.
 *
 * Unlike the room's, a queue the cutoff has closed is still said. The run goes
 * on to `Settling` and its recap either way, and without it the recap is the
 * first anybody hears of why a seat stood empty with time on the clock.
 * `closing` carries which it is, so the prompt promises a start only where the
 * run would still make one.
 */
function cutoffStandstillIn(
  state: RunState,
  now: Instant,
  chosen: Selection,
): NothingFitsTheCutoff | null {
  const deadline = state.deadline
  if (deadline === null) return null
  if (state.stopped !== null || grounded(state)) return null
  if (chosen.acts.commands.length > 0) return null
  if (!aSeatStandsFree(state, now)) return null

  const long = chosen.refused.filter((r) => r.why === 'past-the-deadline').map((r) => r.task)
  const shortest = long.reduce<Task | null>(
    (best, t) => (best === null || plannedMinutes(t) < plannedMinutes(best) ? t : best),
    null,
  )
  if (shortest === null) return null
  if (someRowIsMerelyWaiting(state, now)) return null

  const needs = (t: Task): RowNeeds => ({ task: t.id, needs: plannedMinutes(t) })
  return {
    by: 'the-deadline',
    left: since(deadline, now),
    shortest: needs(shortest),
    rows: long.map(needs),
    closing: deadlineClosesTheQueue(state, now),
  }
}

/**
 * **A seat a row could take now.** The lane under its concurrency, and — when
 * the lane is split into pools — some pool with a free slot and budget left,
 * with every pool above it the same. A pool is only an outer limit through its
 * parent, as `underfilledPools` reads it.
 */
function aSeatStandsFree(state: RunState, now: Instant): boolean {
  if (state.running.length >= state.concurrency) return false
  const pools = state.pools
  if (pools === undefined) return true
  const used = poolUsesFor(state)
  const open = (name: string): boolean => {
    const configured = pools[name]
    return (
      configured !== undefined &&
      configured.concurrency > poolUsage(used, name) &&
      !poolBudgetSpent(name, state, pools, now) &&
      poolLimitedUntil(name, state, now) === null
    )
  }
  return Object.keys(pools).some(
    (name) => !isBenched(name, pools) && [name, ...ancestorPools(name, pools)].every(open),
  )
}

/**
 * Whether waiting is the answer, said from the cheapest row because it is the
 * first that could start.
 *
 * *Bigger than a window* is checked first because it is true of every run:
 * no roll at this rate holds the row, so no run starts it as it stands. The
 * cutoff is checked against the row starting **at** the roll and finishing
 * before the lane stops starting work. `payingWindow` can start a row a little
 * before the roll when its span crosses it, so this errs toward saying the run
 * will not start a row it might just reach — the side a person can act on.
 */
function verdictFor(
  row: Task,
  window: Extract<Headroom, { readonly kind: 'room' }>,
  deadline: Instant | null,
): NoFitVerdict {
  if (row.budget > window.afterReset) return 'bigger-than-a-window'
  if (deadline !== null && isAfter(addTo(window.until, plannedMinutes(row)), deadline)) {
    return 'cutoff-comes-first'
  }
  return 'waits-for-the-roll'
}

/**
 * **Two ticks are the same standstill when nothing a person would act on
 * differs.** The rows, what each asks, and the window.
 *
 * The room itself is left out on purpose. It moves every time a pane repaints
 * — somebody else is spending the shared window — and a standstill re-said on
 * every point of it is the four hundred lines this replaces. The rate cannot
 * move while nothing runs, because calibration samples only when this run's
 * spend moves, so the verdict holds still with it.
 *
 * Rows are compared as a set, because a queue reordered around the same rows
 * is not news. The window is compared within `WINDOW_SLACK`: a scraped face is
 * read to the minute and two panes may resolve it a minute apart, and a window
 * that has rolled is five hours on. The verdict is left out because a moving
 * deadline can turn it while the refused rows and the window stay put; each
 * row's ask is already in the comparison.
 */
function sameStandstill(said: NothingFits, now: NothingFits): boolean {
  if (said.by === 'the-deadline' || now.by === 'the-deadline') {
    return said.by === 'the-deadline' && now.by === 'the-deadline' && sameCutoff(said, now)
  }
  if (Math.abs(said.rolls - now.rolls) > WINDOW_SLACK) return false
  if (said.rows.length !== now.rows.length) return false

  const key = (r: RowAsk): string => `${r.task}\u0000${r.ask}`
  const before = new Set(said.rows.map(key))
  return now.rows.every((r) => before.has(key(r)))
}

/**
 * The cutoff's standstill by the same rule: the rows and what each needs, as a
 * set. **The clock is not compared**, neither the time left nor `closing`.
 * The time left is smaller on every tick, and a standstill re-said each time it
 * shrank would be the per-tick prompt this replaces. `closing` turns when the
 * last row waiting on something else stops fitting as well, and that is the
 * same seat standing empty for the same reason: the evening push would have
 * said it at 22:13 and again at 22:30, a second prompt telling the desk
 * nothing it could act on. Nor can the clock alone add a row: one refused for
 * the cutoff had nothing else stopping it, so it would have started on the
 * tick before it stopped fitting. A row joins only when the queue or the world
 * changes, and that is news.
 */
function sameCutoff(said: NothingFitsTheCutoff, now: NothingFitsTheCutoff): boolean {
  if (said.rows.length !== now.rows.length) return false

  const key = (r: RowNeeds): string => `${r.task}\u0000${r.needs}`
  const before = new Set(said.rows.map(key))
  return now.rows.every((r) => before.has(key(r)))
}

/**
 * **Said once, and then quiet.**
 *
 * The first tick of a standstill writes the refusals it found — §5.9 still
 * wants them, and they carry the arithmetic — then `run.nothing_fits`, then
 * wakes the assistant. Every tick after that finds `state.nothingFits` the
 * same and writes nothing at all, until a start, a changed row or a rolled
 * window makes it a different standstill.
 *
 * A question that did not land is put again, up to `RESEND_CAP`, the way
 * every other question is — without writing the standstill a second time. A
 * run that said it into a busy pane has not yet told anybody.
 */
function sayOnce(
  state: RunState,
  now: Instant,
  standing: NothingFits,
  refusals: readonly EventDraft[],
): Acts {
  const said = state.nothingFits
  if (said !== null && sameStandstill(said, standing)) {
    return {
      commands: askAgain(state, 'nothing-fits') ? [wake('nothing-fits')] : [],
      events: [],
    }
  }

  return {
    commands: [wake('nothing-fits')],
    events: [
      ...refusals,
      {
        at: now,
        origin: BY_THE_STANDSTILL,
        causedBy: null,
        kind: 'run.nothing_fits',
        ...standing,
      },
    ],
  }
}

/**
 * `startWhatFits`, and the one thing it cannot say about itself: that what it
 * refused is everything there is, and that the run is standing still.
 */
function dispatchFrom(state: RunState, now: Instant, window: Headroom): Acts {
  const chosen = select(state, now, window)
  const standing = standstillOf(state, now, window, chosen)
  return standing === null ? chosen.acts : sayOnce(state, now, standing, chosen.acts.events)
}

/** The room's standstill if there is one, and the cutoff's if not. */
const standstillOf = (
  state: RunState,
  now: Instant,
  window: Headroom,
  chosen: Selection,
): NothingFits | null =>
  standstillIn(state, now, window, chosen) ?? cutoffStandstillIn(state, now, chosen)

/**
 * **The standstill as the core sees it now, for the prompt that says it.**
 *
 * `Command.wake` carries a kind and no figures, so the daemon asks the same
 * question `decide` asked, of the same state at the same instant, and gets the
 * same answer. It is the same move `windowFacts` makes for `windowLeft`, and it
 * is exported rather than re-derived so the sentence and the event cannot
 * disagree about what the room was.
 */
export function nothingFitsNow(state: RunState, now: Instant): NothingFits | null {
  const window = headroomOf(state, now)
  return standstillOf(state, now, window, select(state, now, window))
}

/**
 * `runnable` is §5.9's rule and is not re-derived here: preconditions
 * satisfied ∧ lock free ∧ estimate ≤ `freeRoom`, in that order, so the lock is
 * the cause reported when a lock and the arithmetic are both true. **Unknown
 * proceeds** — `freeRoom` answers `unknown` and `runnable` reads it as
 * runnable, which is §5.1's rule stated once rather than at every call site,
 * and refusing on an unknown window is what deadlocked 23 August.
 *
 * The two gates after it belong to the run rather than to the task. §6.5: the
 * deadline governs what may **start**, never what must end — read as *a task
 * may start only if `now + minutes` is at or before the deadline*.
 */
type AdmissionFall = {
  readonly pool: string
  readonly nextPool: string
  readonly chainIndex: number
  readonly waitedSeconds: number
  readonly fault?: RunnerFaultName
  readonly runner?: string
  readonly nextRunner?: string
}

type RunnerAdmission =
  | {
      readonly kind: 'ready'
      readonly pool: string
      readonly chainIndex: number
      readonly waitedSeconds: number
      readonly falls: readonly AdmissionFall[]
    }
  | {
      readonly kind: 'waiting'
      readonly pool: string
      readonly chainIndex: number
      readonly since: Instant
      readonly waitedSeconds: number
      readonly parent: boolean
      readonly faulted: boolean
      /**
       * Set when the last link's pool, or the Claude week it spends, has no
       * budget left. `pool` then names the pool whose budget is spent, which
       * may be an ancestor of the link's own.
       */
      readonly spent?: Spent['why']
      /** Points past the whole pot, set only when `spent` is `pool-overdrawn`. */
      readonly overdrawnBy?: number
      /** Which limit set the spent pool's figure, when its reading says. */
      readonly heldBy?: PoolHeldBy
      readonly falls: readonly AdmissionFall[]
    }

type Spent = {
  readonly why: 'pool-usage-limited' | 'pool-budget-reached' | 'pool-overdrawn' | 'week-cap-reached'
  readonly pool: string
  readonly overdrawnBy?: number
  readonly heldBy?: PoolHeldBy
}

/**
 * **Whether a pool spends the Claude window** — whether it, or a pool above
 * it, is `claude`. The five-hour headroom, the dollar rate and the seven-day
 * cap are all read off Claude panes, so they size and hold only a row that
 * lands there. Codex, pi, Copilot and any other provider each spend a window
 * of their own, which their pool's budget meters.
 *
 * Asked of the pool rather than the runner, because a row can run Claude Code
 * (`kind: 'claude'`) against another provider in a pool of its own. Asked of
 * the runner, such a row would reserve Claude room while it ran, be refused
 * `week-cap-reached` on a week it does not spend, and never start under a
 * Claude hold. A link that names no pool is in the pool
 * named for its runner, so it reads as it did when this asked the runner.
 *
 * **The coupling is by name.** A pool that spends the Claude window under any
 * other name — `anthropic`, say, with every Claude link naming it — is sized
 * against its own budget only: it reserves no Claude room, is not refused
 * `week-cap-reached`, and starts under a Claude hold. The 26 September stack
 * review found it; nothing changed then, because the one config in use names
 * its Claude pool `claude`. `configWarnings` says so at load when a pools
 * table has no pool of that name.
 */
function spendsTheClaudeWindow(pool: string, state: RunState): boolean {
  const above = state.pools === undefined ? [] : ancestorPools(pool, state.pools)
  return [pool, ...above].includes(CLAUDE_POOL)
}

/** The pool at `chainIndex` of a task's pinned chain, as the walk resolves it. */
function poolAt(task: Task, state: RunState, chainIndex: number): string {
  const fallbackKind = state.taskKind ?? 'claude'
  const chosen =
    pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools)[chainIndex] ?? {}
  return poolFor(chosen, chosen.kind ?? fallbackKind)
}

/** The pool a running row landed on: the one its start named, else its link's. */
const runningPool = (running: RunState['running'][number], state: RunState): string =>
  running.pool ?? poolAt(running.task, state, running.chainIndex ?? 0)

/** Whether any link of a task's pinned chain lands off the Claude window. */
function mayLandOffTheClaudeWindow(task: Task, state: RunState): boolean {
  const fallbackKind = state.taskKind ?? 'claude'
  return pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools).some(
    (chosen) => !spendsTheClaudeWindow(poolFor(chosen, chosen.kind ?? fallbackKind), state),
  )
}

/**
 * **What running tasks hold of the Claude window.** `remainingCommitment`
 * reserves an unmeasured task's whole budget, and a Codex task is unmeasured
 * for good, so three Codex tasks at $8 each reserved $24 of Claude room they
 * would never spend — and Claude rows were refused `no-room` while Codex
 * worked. A task running in another pool is left out, even one on the Claude
 * runner.
 *
 * Exported so the prompt's `windowFacts` takes off what this does, and cannot
 * print less room than a start was sized against.
 */
export function claudeCommitment(state: RunState): Dollars {
  return remainingCommitment(
    state.running.filter((r) => spendsTheClaudeWindow(runningPool(r, state), state)),
    spendOf(state),
  )
}

/**
 * **Whether a link has budget left: its pool's, every ancestor's, and the
 * Claude week if it spends that.**
 *
 * A parent is an outer limit, so a child under its own ceiling inside a parent
 * past its own cannot start anything — the same rule `underfilledPools` reads.
 * `readingForPool` walks up for a *missing* reading; this walks up for a
 * *ceiling*, which is a different question.
 *
 * The Claude week is here because with every pool metered `poolBudgetsGovern`
 * turns the global cap off, and the `claude` pool's reading was the five-hour
 * figure alone. No Claude row was held to the week or to the noon lane's daily
 * share. A Codex link is not held to it: the Claude week is not Codex's to
 * spend.
 */
function spentAt(pool: string, state: RunState, now: Instant): Spent | null {
  const pools = state.pools
  if (poolLimitedUntil(pool, state, now) !== null) return { why: 'pool-usage-limited', pool }
  if (pools !== undefined) {
    const over = [pool, ...ancestorPools(pool, pools)].find((name) => {
      const budget = pools[name]?.budget
      return (
        budget !== undefined &&
        overPoolBudget(budget, readingForPool(name, state.poolReadings, pools, now))
      )
    })
    if (over !== undefined) {
      /**
       * A pot spent past its whole is named as that, with how far past, so the
       * refusal says *overdrawn by 5 points* rather than *at the ceiling* for
       * an account at 105%. At exactly 100 it is a pool at its ceiling.
       */
      const reading = readingForPool(over, state.poolReadings, pools, now)
      const by = poolOverdrawnBy(reading)
      /**
       * Which limit held it, because one name covers three: the five-hour
       * window, the week, and the week against the day's share. On
       * `2026-10-03-midnight` `codex-astra` was refused `pool-budget-reached`
       * at 06:00 after its five-hour window had reset at 05:21, and the refusal
       * read as that window still holding. It was the day's share — the week
       * stood at 16% on day 1 against 14.29% — and nothing in the line said so.
       */
      const heldBy =
        reading !== null && reading.shape === 'window' && reading.held !== undefined
          ? { heldBy: reading.held }
          : {}
      return by > 0
        ? { why: 'pool-overdrawn', pool: over, overdrawnBy: by, ...heldBy }
        : { why: 'pool-budget-reached', pool: over, ...heldBy }
    }
  }
  if (spendsTheClaudeWindow(pool, state) && overWeekCap(state, now)) {
    return { why: 'week-cap-reached', pool }
  }
  return null
}

/**
 * **Whether the pool that ends this lane has reached its line.** The lane's
 * `endsWith` names it and `spentAt` answers for it, so the line is the one a
 * start on that pool would be refused at. Absent, the lane has no such pool and
 * nothing ends it, which is every night lane.
 *
 * A usage limit is not that line: it lifts at a known time, and a lane that
 * ended on one would leave its rows for nobody.
 *
 * Exported because `outcomeOf` asks it too: a run this closed has every row
 * left refused `lane-ended`, and without the question there it read `stuck`.
 */
export const laneEnded = (state: RunState, now: Instant): boolean => {
  if (state.endsWith === null) return false
  const spent = spentAt(state.endsWith, state, now)
  return spent !== null && spent.why !== 'pool-usage-limited'
}

export const ancestorPools = (pool: string, pools: PoolsConfig): readonly string[] => {
  const ancestors: string[] = []
  const seen = new Set<string>()
  let parent = pools[pool]?.parent
  while (parent !== undefined && !seen.has(parent)) {
    ancestors.push(parent)
    seen.add(parent)
    parent = pools[parent]?.parent
  }
  return ancestors
}

/**
 * **When a usage limit on this pool lifts**, or `null` when none stands.
 *
 * Read from the holds `task.limited` left, never from a pane, so it clears by
 * the clock: on 11 December 2026 the limit stopped every Codex pane, the state
 * that shut the pool waited for one of them to come back, and the run sat idle
 * from the 8:39 PM reset until it was stopped at 10:41 PM.
 *
 * One account stands behind a pool, its parent and its siblings, so a hold on
 * any pool that shares an ancestor with this one counts.
 */
export function poolLimitedUntil(pool: string, state: RunState, now: Instant): Instant | null {
  return latestHoldEnd(pool, state, (until) => until > now)
}

/**
 * **When the latest usage limit on this pool lifted**, or `null` when none has.
 * A figure read before that instant describes the window the limit closed.
 */
export function poolLimitPassedAt(pool: string, state: RunState, now: Instant): Instant | null {
  return latestHoldEnd(pool, state, (until) => until <= now)
}

function latestHoldEnd(pool: string, state: RunState, counts: (until: Instant) => boolean): Instant | null {
  const family = (name: string): readonly string[] => [
    name,
    ...(state.pools === undefined ? [] : ancestorPools(name, state.pools)),
  ]
  const mine = new Set(family(pool))
  let latest: Instant | null = null
  for (const hold of state.limited ?? []) {
    if (!counts(hold.until) || (latest !== null && hold.until <= latest)) continue
    const row = state.running.find((r) => r.task.id === hold.task)
    const shut = hold.pool ?? (row === undefined ? undefined : runningPool(row, state))
    if (shut !== undefined && family(shut).some((name) => mine.has(name))) latest = hold.until
  }
  return latest
}

const poolUsage = (used: ReadonlyMap<string, number>, pool: string): number =>
  used.get(pool) ?? 0

function poolUsesFor(state: RunState): Map<string, number> {
  const used = new Map<string, number>()
  if (state.pools === undefined) return used
  for (const running of state.running) {
    const chain = pinnedChainFor(
      running.task,
      state.taskAgents,
      state.taskKind ?? 'claude',
      state.pools,
    )
    const chosen = chain[running.chainIndex ?? 0] ?? {}
    const pool = running.pool ?? poolFor(chosen, state.taskKind ?? 'claude')
    for (const name of [pool, ...ancestorPools(pool, state.pools)]) {
      used.set(name, poolUsage(used, name) + 1)
    }
  }
  return used
}

/**
 * **M7-08 — a lane can be busy and a seat inside it idle, and nothing saw it.**
 *
 * His words, 22 September 00:34, after a night that wrote two rows for one
 * seat and then let it stand: *"'i only wrote two rows' means nothing when you
 * write rows throughout the night continuously while refill is on. the concept
 * of refill needs to be expanded? refill needs to exist per inference lane,
 * perhaps? there are some interactions i hadnt forseen between multiple
 * inference types."*
 *
 * Refill asked one question — *is the lane's queue empty?* — and the lane is
 * the wrong unit for it now that a row names the pool it runs on. Run
 * `2026-09-22-midnight` is the measurement: a one-seat pool freed at 00:22:59
 * when its row retired, and nothing started on it until
 * 00:38:09, when four rows arrived from the queue file by an edit refill had no
 * part in. Fifteen minutes and ten seconds of a seat with `concurrency: 1`, a
 * `seat` budget that can never be over, and eight pending rows in the queue —
 * every one of them bound for `claude`, so `startable(state).length === 0` was
 * false on every tick and `queue-empty` was never asked once all night.
 *
 * So the question is asked per pool. A pool that could take a row and has none
 * is an **under-fill**, and it is the same fact the old test found: a lane with
 * nothing startable under-fills every pool that has room, so this subsumes the
 * lane-wide reading rather than sitting beside it.
 *
 * **What counts as a row this pool already has.** Preconditions met and lock
 * free, and nothing else. A row refused for money is still this pool's work —
 * that is `nothing-fits`' business and asking for more rows would be the wrong
 * answer to it. A row refused at a capacity cap is likewise still its pool's
 * work, and a pool at its cap is not under-filled anyway. And a row speaks for
 * **every** pool in its runner chain, not only the link it would be admitted to
 * this second, so a first link that is briefly full does not read as an
 * under-fill of the second link the row is about to fall to.
 *
 * **A pool no class routes to is still named, and that is deliberate.**
 * `codex-heavy` has a slot and a budget and nothing in `taskAgents` points at
 * it, so it reads as under-filled every night until a row names it through its
 * own `agent.pool`. That is the true answer — it is capacity nobody is using —
 * and suppressing it would hide the one thing this exists to show. The desk
 * decides whether to feed a pool; this only says which ones are standing.
 *
 * `null` pools — a config with no `pools` table — answer with nothing, which
 * leaves the lane-wide reading exactly as it was.
 */
export type Underfill = {
  readonly pool: string
  /** Slots free in the pool itself, after what is running. At least one. */
  readonly free: number
  readonly concurrency: number
}

export function underfilledPools(state: RunState, now: Instant): readonly Underfill[] {
  const pools = state.pools
  if (pools === undefined) return []

  const used = poolUsesFor(state)
  const room = freeRoom(headroomOf(state, now), claudeCommitment(state))
  const when = whenFor(state, now)
  const fallbackKind = state.taskKind ?? 'claude'

  const spokenFor = new Set<string>()
  for (const task of startable(state)) {
    const verdict = runnable(task, state.world, state.locks, room, when)
    if (verdict.kind === 'blocked' && verdict.why !== 'no-room') continue
    /**
     * The pinned chain, because a row pinned to `claude` cannot fall to
     * `codex-luna` and so does not speak for it. Reading the full chain here
     * would hide an idle pool behind rows that are forbidden to use it.
     */
    for (const chosen of pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools)) {
      const pool = poolFor(chosen, chosen.kind ?? fallbackKind)
      /**
       * **A child's row is its parent's row.** A parent pool is a shared
       * ceiling rather than a destination of its own: `codex` holds three
       * slots that `codex-luna`, `codex-heavy` and `codex-astra` draw from,
       * and no row in this config names it. Without this line every queue
       * whose Codex rows name a leaf reads as an under-fill of `codex`, and
       * refill is asked for work the queue already holds.
       */
      for (const name of [pool, ...ancestorPools(pool, pools)]) spokenFor.add(name)
    }
  }

  const freeIn = (pool: string): number => {
    const configured = pools[pool]
    return configured === undefined ? 0 : configured.concurrency - poolUsage(used, pool)
  }

  /**
   * **A pool with no budget left has no room, exactly as a full one has none.**
   *
   * Read against its own budget *and* every ancestor's, which is the same
   * shape as the capacity test on the line above and is there for the same
   * reason: a parent is an outer limit, and a child under its own ceiling
   * inside a parent that is over its own cannot start anything either.
   * `readingForPool` already walks up for a *missing* reading; this walks up
   * for a *ceiling*, which is a different question — a child may carry its own
   * reading and so never consult its parent's at all.
   */
  const outOfBudget = (pool: string): boolean =>
    poolBudgetSpent(pool, state, pools, now) || poolLimitedUntil(pool, state, now) !== null

  return Object.keys(pools).flatMap((pool) => {
    /**
     * A benched pool is never offered, however many slots stand free. On 27
     * September this line named `codex (3 of 3 free)` and four more pools he
     * had ruled out that morning, twice in 35 seconds.
     */
    if (isBenched(pool, pools)) return []
    if (spokenFor.has(pool)) return []
    /**
     * **Free in a child is the least of its own room and every ancestor's.**
     * A parent is a shared ceiling: `codex-luna` with two of its five slots
     * free inside a `codex` with one free can start one row, not two, and a
     * parent with none leaves every child with none. Run `2026-10-01-midnight`
     * named `codex-heavy (1 of 1 free)` and `codex-astra (1 of 1 free)` under
     * a full `codex`; this is the same chain a start is admitted through.
     */
    const free = Math.min(freeIn(pool), ...ancestorPools(pool, pools).map(freeIn))
    if (free <= 0) return []
    if (outOfBudget(pool)) return []
    return [{ pool, free, concurrency: pools[pool]?.concurrency ?? free }]
  })
}

/**
 * **The idle pools to ask about, once per idle stretch** (the desk's ruling of
 * 6 December).
 *
 * With one pool full and its rows waiting, another pool can sit idle all night,
 * because `wantsMoreWork` stays silent while a row is merely waiting.
 * That silence is the 23 September fix and stays: the desk is not told *"there
 * is nothing to run"* over a lane with rows to run. This is the narrow ask
 * beside it. A pool with nothing running in it, that no queued row can use,
 * while some row waits on a full pool, is asked about once, through a helper.
 * `idlePoolsAsked` holds the pools already asked; a row started in the pool
 * opens its next stretch.
 *
 * Empty when the run may not refill, or when no row is merely waiting: then
 * the lane's own `queue-empty` already speaks for every idle pool.
 */
export function idlePoolAsks(state: RunState, now: Instant): readonly string[] {
  if (!mayRefill(state, now) || !someRowIsMerelyWaiting(state, now)) return []
  const asked = state.idlePoolsAsked ?? []
  return underfilledPools(state, now)
    .filter((pool) => pool.free === pool.concurrency && !asked.includes(pool.pool))
    .map((pool) => pool.pool)
}

function fallEventFor(
  task: TaskId,
  fall: AdmissionFall,
  now: Instant,
  _fallbackKind: string,
): EventDraft {
  if (fall.fault !== undefined && fall.runner !== undefined) {
    return {
      at: now,
      origin: BY_THE_CORE,
      causedBy: null,
      kind: 'runner.skipped',
      task,
      runner: fall.runner,
      fault: fall.fault,
      next: fall.nextRunner ?? fall.runner,
      pool: fall.pool,
      chainIndex: fall.chainIndex,
    }
  }
  return {
    at: now,
    origin: BY_THE_CORE,
    causedBy: null,
    kind: 'runner.fell',
    task,
    pool: fall.pool,
    chainIndex: fall.chainIndex,
    nextPool: fall.nextPool,
    waitedSeconds: fall.waitedSeconds,
  }
}

/**
 * One walk down a row's runner chain: what every link is judged against, and
 * the falls taken so far. `falls` grows as the walk goes and is the array the
 * admission it ends on carries.
 */
type AdmissionWalk = {
  readonly task: Task
  readonly state: RunState
  readonly now: Instant
  readonly used: ReadonlyMap<string, number>
  readonly chain: ReturnType<typeof pinnedChainFor>
  readonly waiting: RunState['runnerWaits'][number] | undefined
  readonly fallbackKind: string
  readonly falls: AdmissionFall[]
  /** Whether the Claude window's free room is short of this row's budget. */
  readonly unpaidByClaude: boolean
}

type ChainLink = ReturnType<typeof pinnedChainFor>[number]

/** A link either admits or holds the row (an admission), or passes it on (a fall). */
type LinkVerdict = RunnerAdmission | { readonly kind: 'fall'; readonly fall: AdmissionFall }

function runnerAdmissionFor(
  task: Task,
  state: RunState,
  now: Instant,
  used: ReadonlyMap<string, number>,
  /** The Claude window's free room, which only a Claude link is sized against. */
  room: FreeRoom,
): RunnerAdmission {
  const fallbackKind = state.taskKind ?? 'claude'
  const waiting = state.runnerWaits.find((w) => w.task === task.id)
  const walk: AdmissionWalk = {
    task,
    state,
    now,
    used,
    /**
     * The row's pin, applied once here. Every index below — the `chainIndex` on
     * `runner.waited`, on `runner.fell` and on the `start-task` command — is an
     * index into *this* chain, which is why `poolUsesFor` and the daemon's own
     * `#startTask` must cut it the same way.
     */
    chain: pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools),
    waiting,
    fallbackKind,
    falls: [],
    unpaidByClaude: roomShortfall(room, task, whenFor(state, now)) > 0,
  }

  for (let index = waiting?.chainIndex ?? 0; index < walk.chain.length; index += 1) {
    const verdict = linkVerdict(walk, index)
    if (verdict.kind !== 'fall') return verdict
    walk.falls.push(verdict.fall)
  }
  return pastTheChain(walk)
}

/**
 * The link of a row's runner chain dispatch would choose on this tick, and
 * whether it would start on it or wait there. A row held for want of a host is
 * out of dispatch, so the daemon asks here what it would be started with.
 */
export function nextRunnerFor(task: Task, state: RunState, now: Instant): { readonly chainIndex: number; readonly ready: boolean } {
  const room = freeRoom(headroomOf(state, now), claudeCommitment(state))
  const admission = runnerAdmissionFor(task, state, now, poolsInUse(state), room)
  return { chainIndex: admission.chainIndex, ready: admission.kind === 'ready' }
}

/** Seconds the row has waited on this chain, or none if this is its first try. */
function waitedOnChain(walk: AdmissionWalk): number {
  return Math.max(0, Math.floor((walk.now - (walk.waiting?.since ?? walk.now)) / 1000))
}

/** The link after `index`, named by its pool. */
function nextPoolAfter(walk: AdmissionWalk, index: number): string {
  const next = walk.chain[index + 1] ?? {}
  return poolFor(next, next.kind ?? walk.fallbackKind)
}

function linkVerdict(walk: AdmissionWalk, index: number): LinkVerdict {
  const chosen = walk.chain[index] ?? {}
  const kind = chosen.kind ?? walk.fallbackKind
  const pool = poolFor(chosen, kind)
  return (
    faultedLink(walk, index, kind, pool) ??
    spentLink(walk, index, chosen, pool) ??
    unpaidLink(walk, index, chosen, pool) ??
    seatedLink(walk, index, chosen, pool)
  )
}

/** A link whose runner is faulted passes the row on, or holds it if it is the last. */
function faultedLink(
  walk: AdmissionWalk,
  index: number,
  kind: string,
  pool: string,
): LinkVerdict | null {
  const runnerFault = (walk.state.runnerFaults ?? []).find((f) => f.runner === kind)
  if (runnerFault === undefined) return null
  const sinceAt = walk.waiting?.since ?? walk.now
  const waitedSeconds = waitedOnChain(walk)
  if (index < walk.chain.length - 1) {
    const next = walk.chain[index + 1] ?? {}
    const nextKind = next.kind ?? walk.fallbackKind
    return {
      kind: 'fall',
      fall: {
        pool,
        nextPool: poolFor(next, nextKind),
        chainIndex: index,
        waitedSeconds,
        fault: runnerFault.fault,
        runner: kind,
        nextRunner: nextKind,
      },
    }
  }
  return {
    kind: 'waiting',
    pool,
    chainIndex: index,
    since: sinceAt,
    waitedSeconds,
    parent: false,
    faulted: true,
    falls: walk.falls,
  }
}

/**
 * A link may fall when it names a wait, or names no pool at all. One that
 * names its pool with no `waitMinutes` waits on that pool for good.
 */
const mayFallFrom = (chosen: ChainLink): boolean =>
  (chosen.waitMinutes ?? (chosen.pool === undefined ? 0 : undefined)) !== undefined

/**
 * **A spent budget is a pool with no room, tested here, inside the walk.**
 *
 * It was tested after the walk, against whatever link the walk picked, so a
 * `research` row whose Codex pool was spent never reached the Claude link
 * behind it and was refused `pool-budget-reached` all night while Claude
 * had room.
 *
 * It falls where a full pool would fall, and nowhere else: a link naming
 * its pool with no `waitMinutes` waits on that pool for good, so a row
 * whose class names only `codex-luna` does not escape to the bare default
 * link `runnerChainFor` appends. But it falls at once rather than after
 * `waitMinutes`, because a full pool frees when a task ends and a spent
 * window frees only when it rolls.
 */
function spentLink(
  walk: AdmissionWalk,
  index: number,
  chosen: ChainLink,
  pool: string,
): LinkVerdict | null {
  const spent = spentAt(pool, walk.state, walk.now)
  if (spent === null) return null
  const waitedSeconds = waitedOnChain(walk)
  if (mayFallFrom(chosen) && index < walk.chain.length - 1) {
    return {
      kind: 'fall',
      fall: { pool, nextPool: nextPoolAfter(walk, index), chainIndex: index, waitedSeconds },
    }
  }
  return {
    kind: 'waiting',
    pool: spent.pool,
    chainIndex: index,
    since: walk.waiting?.since ?? walk.now,
    waitedSeconds,
    parent: false,
    faulted: false,
    spent: spent.why,
    ...(spent.overdrawnBy === undefined ? {} : { overdrawnBy: spent.overdrawnBy }),
    ...(spent.heldBy === undefined ? {} : { heldBy: spent.heldBy }),
    falls: walk.falls,
  }
}

/**
 * **A Claude link the Claude window cannot pay for falls as a spent one
 * does.** Dollars were tested only in `refusalFor`, after the walk had
 * settled on the Claude link, so a `code` row with $0.39 of Claude room
 * against a $4 ask was refused `no-room` while its Codex link stood idle.
 * The same rule of where it may fall, and for the same reason it falls at
 * once: a window frees when it rolls, not when a task ends. Where it may
 * not fall, the walk goes on as before and `refusalFor` says `no-room`.
 */
function unpaidLink(
  walk: AdmissionWalk,
  index: number,
  chosen: ChainLink,
  pool: string,
): LinkVerdict | null {
  if (
    !spendsTheClaudeWindow(pool, walk.state) ||
    !walk.unpaidByClaude ||
    !mayFallFrom(chosen) ||
    index >= walk.chain.length - 1
  ) {
    return null
  }
  return {
    kind: 'fall',
    fall: {
      pool,
      nextPool: nextPoolAfter(walk, index),
      chainIndex: index,
      waitedSeconds: waitedOnChain(walk),
    },
  }
}

/**
 * A link with a free seat in its pool and in every pool above it admits the
 * row. A full one holds the row until its wait runs out, then passes it on;
 * the last link holds it for good.
 */
function seatedLink(walk: AdmissionWalk, index: number, chosen: ChainLink, pool: string): LinkVerdict {
  const { state, used } = walk
  const configuredPools = state.pools ?? {}
  const capacity = configuredPools[pool]?.concurrency
  const ownFull = capacity !== undefined && poolUsage(used, pool) >= capacity
  const parent = (state.pools === undefined ? [] : ancestorPools(pool, state.pools)).find(
    (ancestor) => {
      const config = configuredPools[ancestor]
      return config !== undefined && poolUsage(used, ancestor) >= config.concurrency
    },
  )
  const waitedSeconds = waitedOnChain(walk)
  if (!ownFull && parent === undefined) {
    return { kind: 'ready', pool, chainIndex: index, waitedSeconds, falls: walk.falls }
  }

  const isLast = index === walk.chain.length - 1
  const namedPool = chosen.pool !== undefined
  const waitMinutes = chosen.waitMinutes ?? (namedPool ? undefined : 0)
  const waitExpired = isLast || (waitMinutes !== undefined && waitedSeconds >= waitMinutes * 60)
  if (!waitExpired || isLast) {
    return {
      kind: 'waiting',
      pool: ownFull ? pool : (parent ?? pool),
      chainIndex: index,
      since: walk.waiting?.since ?? walk.now,
      waitedSeconds,
      parent: !ownFull && parent !== undefined,
      faulted: false,
      falls: walk.falls,
    }
  }
  return {
    kind: 'fall',
    fall: { pool, nextPool: nextPoolAfter(walk, index), chainIndex: index, waitedSeconds },
  }
}

/** Every link passed the row on, or the chain was empty: it waits on the last one. */
function pastTheChain(walk: AdmissionWalk): RunnerAdmission {
  const last = walk.chain[walk.chain.length - 1] ?? {}
  return {
    kind: 'waiting',
    pool: poolFor(last, last.kind ?? walk.fallbackKind),
    chainIndex: Math.max(0, walk.chain.length - 1),
    since: walk.waiting?.since ?? walk.now,
    waitedSeconds: waitedOnChain(walk),
    parent: false,
    faulted: false,
    falls: walk.falls,
  }
}

/**
 * **Whether this task's own pools meter it, so the global week cap must not.**
 *
 * `budget.windowCeilingPct` and the seven-day cap measure **one** window — the
 * Claude subscription's — and they were the only budget there was. A row bound
 * for Codex was still refused `week-cap-reached` against a figure that had
 * nothing to do with Codex. Measured on 19 September: rows spent 11 h 33 m
 * waiting on the Claude pool while Codex sat at 1% of its week and took no
 * work at all.
 *
 * One change gave a pool its own budget and the next wired its reading, and the
 * comment below `runnerAdmissionFor` already said the intended rule — *"pools
 * with no budget configured fall through to the global `overWeekCap`"*. It was
 * never true, because the global cap ran first and refused everything.
 *
 * **His ruling, 19 September 2026:** *"'Global' week cap is no longer a thing,
 * it's all based on each usage lane."* The global cap is the legacy path from
 * here, kept for a config that has not yet declared per-lane budgets. It is
 * not the authority over a row whose lanes each carry their own meter.
 *
 * **Every** pool the chain could land on must meter itself before the global
 * cap yields. That is the ruling applied honestly rather than a softening of
 * it: an unmetered link is a way for a row to reach a usage lane nobody is
 * measuring, and a lane nobody measures is what the old global cap stood in
 * for. A config with no `pools` table, or with any budget-less pool in the
 * chain, keeps today's behavior unchanged.
 */
export function poolBudgetsGovern(task: Task, state: RunState): boolean {
  const pools = state.pools
  if (pools === undefined) return false
  const fallbackKind = state.taskKind ?? 'claude'
  /**
   * The **pinned** chain, because "every pool the chain could land on" is a
   * statement about where this row can actually go. A pinned row cannot reach a
   * link outside its pin, so an unmetered pool beyond the pin is not a way for
   * it to reach a lane nobody is measuring.
   */
  const chain = pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools)
  if (chain.length === 0) return false
  return chain.every((chosen) => {
    const kind = chosen.kind ?? fallbackKind
    return pools[poolFor(chosen, kind)]?.budget !== undefined
  })
}

/**
 * **Why a row whose pinned chain is empty has nothing to start on.** A served
 * chain left empty names the cut that emptied it, the person's block first; a
 * served chain the pin or a bench emptied names those.
 */
function emptyChainWhy(task: Task, state: RunState, fallbackKind: string): Refusal {
  if (servedChainFor(task, state.taskAgents, fallbackKind, state.pools).length === 0) {
    const chain = runnerChainFor(task, state.taskAgents)
    if (chain.some((chosen) => whyModelBlocked(chosen.model, state.taskAgents?.blocked) !== null)) {
      return 'model-blocked'
    }
    return chain.some((chosen) => whyWorkKindForbids(task, chosen) !== null)
      ? 'work-kind-forbids-model'
      : 'no-runner-serves-its-model'
  }
  return pinnedChainFor(task, state.taskAgents, fallbackKind, undefined).length === 0
    ? 'pin-names-no-runner'
    : 'pool-benched'
}

function refusalFor(
  task: Task,
  state: RunState,
  now: Instant,
  room: FreeRoom,
  running: number,
  /**
   * Required rather than read off `state`, for the reason `when` is required on
   * `runnable`: within a tick the state's lock table is already out of date,
   * and a caller that forgot this argument would silently get 29 August back.
   */
  held: readonly LockHold[],
  usedPools: ReadonlyMap<string, number>,
): Refused | null {
  /**
   * **First, above the task's own readiness.** Every other test here asks
   * whether this task could run; this one says the run is over. A stopped night
   * that reported `lock-held` or a shortfall against its remaining rows would
   * name a reason that was never the reason.
   */
  if (state.stopped !== null) return { why: 'run-stopped', holder: null }
  /** Grounded — second, for the same reason, and it lifts where a stop does not. */
  if (grounded(state)) return { why: 'run-grounded', holder: null }
  /** Third: the lane's own line is spent, so no pool's room is the question. */
  if (laneEnded(state, now)) return { why: 'lane-ended', holder: null }

  /**
   * **Second, because it is the one refusal here that waiting cannot clear.**
   *
   * A pin naming pools no link in the row's chain uses leaves nothing to walk,
   * so the row cannot start on this tick or on any later one. Every cap below
   * is temporary and would mask it with a reason that is true of the run and
   * false of the row — all night, in a log a person reads in the morning.
   *
   * It carries no `pool`, which is not an omission: there is no pool to name.
   * The start loop reads that and emits neither `runner.fell` nor
   * `runner.waited` for the row, so the log says the one true thing once per
   * tick and invents no wait on a pool the row will never reach.
   *
   * An unpinned row cannot reach this — `runnerChainFor` never returns an empty
   * chain — so nothing that ran before this field behaves differently.
   */
  const fallbackKind = state.taskKind ?? 'claude'
  if (unknownWorkKindOf(task) !== null) return { why: 'unknown-work-kind', holder: null }
  if (reviewTierRefuses(task, state, fallbackKind)) return { why: 'review-tier-refused', holder: null }
  /**
   * **A model the person blocked never starts (FM-HP-04)**, ahead of the
   * routing table's own refusals: it is the person's word, and the reason a
   * reader most needs to see. A row naming one, or a reviewer on one, is
   * refused here; a chain left empty by cut blocked links is refused below.
   */
  if (modelBlockedFor(task, state)) return { why: 'model-blocked', holder: null }
  if (forbiddenModelNamedBy(task, state.taskAgents) !== null) {
    return { why: 'work-kind-forbids-model', holder: null }
  }
  if (pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools).length === 0) {
    return { why: emptyChainWhy(task, state, fallbackKind), holder: null }
  }
  /**
   * **A row that names a benched pool is refused even with a link to spare.**
   * Its own `agent` or its pin asked for that pool by name, and running it on
   * whatever link is left would hand it a seat it did not ask for. The daemon
   * refuses such a row at the queue read, so this is the door a row added
   * through a control file comes in by.
   */
  if (benchedPoolNamedBy(task, state.taskAgents, fallbackKind, state.pools) !== null) {
    return { why: 'pool-benched', holder: null }
  }

  const admission = runnerAdmissionFor(task, state, now, usedPools, room)
  const verdict = runnable(task, state.world, held, room, whenFor(state, now))
  /**
   * **A row is sized against the window of the pool it lands on.** `room` is
   * the Claude window's, so a row whose link runs elsewhere is not refused
   * `no-room` by it: a $6 Codex row was refused against $1.95 of Claude room
   * it would never have spent, and a Codex row sat idle while Claude stood at
   * 95%. Its own pool's budget is what meters it, inside the walk.
   */
  const unpaid =
    verdict.kind === 'blocked' &&
    verdict.why === 'no-room' &&
    !spendsTheClaudeWindow(poolAt(task, state, admission.chainIndex), state)
  if (verdict.kind === 'blocked' && !unpaid) {
    return verdict.why === 'lock-held'
      ? {
          why: verdict.why,
          holder:
            verdict.run === undefined
              ? {
                  lock: verdict.lock,
                  task: verdict.by,
                  lastSignal: lastSignalOf(state, verdict.by),
                }
              : { lock: verdict.lock, task: verdict.by, lastSignal: null, run: verdict.run },
        }
      : { why: verdict.why, holder: null, ...('detail' in verdict ? { detail: verdict.detail } : {}) }
  }
  if (!poolBudgetsGovern(task, state) && overWeekCap(state, now)) {
    return { why: 'week-cap-reached', holder: null }
  }
  if (pastDeadline(state, addTo(now, plannedMinutes(task)))) {
    return { why: 'past-the-deadline', holder: null }
  }
  if (running >= state.concurrency) return { why: 'at-the-lane-cap', holder: null }
  /**
   * **Per-pool budget is tested inside the walk**, link by link and parents
   * included, so a spent link falls to the next as a full one does, and a
   * row reaches this only when its last link is spent too. One pool exhausted
   * must not stop a row bound for another — that is the whole point of
   * splitting the budget per pool.
   */
  if (admission.kind === 'waiting') {
    return {
      why:
        admission.spent ??
        (admission.faulted
          ? 'runner-faulted'
          : admission.parent
            ? 'at-the-parent-pool-cap'
            : 'at-the-pool-cap'),
      pool: admission.pool,
      holder: null,
      ...(admission.overdrawnBy === undefined ? {} : { overdrawnBy: admission.overdrawnBy }),
      ...(admission.heldBy === undefined ? {} : { heldBy: admission.heldBy }),
    }
  }

  return null
}

/**
 * **A pool cap is a wait nobody at the desk can shorten.** A slot frees when a
 * running row on that pool ends, and the next tick's pass starts the waiting
 * row itself. The parent's cap is the same wait one level up.
 */
const waitsOnAPool = (why: Refusal): boolean =>
  why === 'at-the-pool-cap' || why === 'at-the-parent-pool-cap'

/**
 * **Whether a pass's starts left a slot free that runnable work could use** —
 * one in the lane, and one in the pool of a row the pass started, with every
 * pool above it the same. A lane with no `pools` table has only the lane cap.
 *
 * Read off the pass's own counts rather than asked again, because the pass has
 * already charged its starts: a start into the last slot leaves nothing here.
 */
function aStartLeftRoom(state: RunState, pass: Selection): boolean {
  if (pass.running >= state.concurrency) return false
  const pools = state.pools
  if (pools === undefined) return true
  const open = (name: string): boolean => {
    const configured = pools[name]
    return configured === undefined || configured.concurrency > poolUsage(pass.usedPools, name)
  }
  return pass.acts.commands.some(
    (c) =>
      c.kind === 'start-task' &&
      c.pool !== undefined &&
      [c.pool, ...ancestorPools(c.pool, pools)].every(open),
  )
}

/**
 * **The rows that could start but for a full pool**, read off the dispatcher's
 * own pass so the count on `feed-queue` and admission cannot disagree about
 * which rows those are. `slotsFor` takes them out of `runnable`: a row the
 * desk can do nothing about is not one to tell the desk it can start.
 *
 * **The pass, not each row on its own.** The daemon renders the prompt from
 * the state `decide` was given, before the tick's starts fold in. On
 * `2026-09-25-midnight` that state held two of three Claude slots, so each
 * row asked alone found one free; the pass gave it to the first and refused
 * the rest `at-the-pool-cap`. Asking row by row would have counted every one
 * of them runnable, which is the defect this exists to remove.
 *
 * Nothing here changes what starts. `select` is pure and this keeps only its
 * refusals.
 */
export function waitingOnAPool(state: RunState, now: Instant): ReadonlySet<TaskId> {
  return new Set(
    select(state, now, headroomOf(state, now))
      .refused.filter((r) => waitsOnAPool(r.why))
      .map((r) => r.task.id),
  )
}

/**
 * The refusal and whoever caused it. Only `lock-held` has a `holder`, because
 * only a lock refusal is caused by another task rather than by the run's own
 * arithmetic.
 */
type Refused = {
  readonly why: Refusal
  readonly holder: LockHolder | null
  readonly detail?: string
  readonly pool?: string
  readonly overdrawnBy?: number
  readonly heldBy?: PoolHeldBy
}

/** The moment the run is asking, and the cutoff it is asking under. */
const whenFor = (state: RunState, now: Instant): When => ({
  now,
  deadline: state.deadline,
})

/**
 * The arithmetic the refusal carries, whatever the refusal was. An unknown
 * window has no shortfall to report — that is not the same as a shortfall of
 * nothing, and §5.1 is the reason it is not a zero read as room.
 *
 * It asks `payingWindow` rather than reading `room.dollars`, so the figure on
 * `run.no_room` is the one the refusal was actually made against. A shortfall
 * measured against the wrong window is how 27 August read as a $5.35 gap that
 * no amount of waiting would close.
 */
function roomShortfall(room: FreeRoom, task: Task, when: When): Dollars {
  switch (room.kind) {
    case 'known':
      return shortfall(task.budget, payingWindow(task, room, when))
    case 'none':
      return task.budget
    case 'unknown':
      return NO_DOLLARS
    default: {
      const never: never = room
      return never
    }
  }
}

/**
 * §5.2 — *"without this case, `Command.abandon` has nowhere to land"*. A task
 * that started and will never write a sentinel is closed here, on the four
 * signals and the wall-clock backstop `completionOf` already weighs, and never
 * on a sleep. Leaving it open is what leaves a run holding a task forever, and
 * what would leave `Settling` waiting on one forever.
 *
 * A quiet task inside its backstop is answered here too, by `quietOf`: nudged,
 * then let go, so its row and its lock are not held for the whole budget.
 */
function abandonments(state: RunState, now: Instant): readonly Command[] {
  return state.running.flatMap((r): readonly Command[] => {
    /**
     * **A running entry whose sentinel is already in cannot resolve.**
     *
     * The ordinary path takes a task out of `running` on the `sentinel.seen`
     * that closes it, so a running entry and a sentinel for the same id do not
     * normally coexist. When they do, this pane is a second start against an id
     * that has already written its one file: `sentinel.seen` is recorded once
     * per id, no second `agent.retired` follows, and the entry sits in
     * `running` forever.
     *
     * `completionOf` answers `finished` for it — correctly, the task *is*
     * finished — so the four signals are never weighed and
     * `no-signal-past-backstop` never fires. Measured on 2026-08-26-midnight:
     * five such entries, zero `task.abandoned` in 21,997 events, `Settling`
     * entered at 11:35 and still there an hour later, so `build-recap` was
     * never sent and the run never ended.
     *
     * Checked before `completionOf` because `finished` is the answer that hides
     * it. `#startTask` now refuses the second start outright, and this is the
     * other half: a run that already holds one gets out of `Settling` anyway.
     */
    if (state.sentinels.some((s) => s.task === r.task.id)) {
      return [{ kind: 'abandon', task: r.task.id, why: 'already-finished' }]
    }

    const done = completionOf(r.task.id, state.sentinels, state, now)
    if (done.kind === 'abandoned') return [{ kind: 'abandon', task: r.task.id, why: done.why }]
    if (done.kind !== 'held') return []

    /**
     * **Inside the backstop, quiet is acted on rather than waited out** —
     * `quietOf` says why and how. A nudge, then an abandonment that releases
     * the lock, or the `continue` a usage-limit hold owes once it has passed.
     */
    const quiet = quietOf(r.task.id, state, now, readsWorking(state, r.pane))
    switch (quiet.kind) {
      case 'nudge':
        return [{ kind: 'nudge', task: r.task.id, attempt: 1 }]
      case 'abandon':
        return [{ kind: 'abandon', task: r.task.id, why: 'quiet-after-nudge' }]
      case 'continue':
        return [{ kind: 'continue', task: r.task.id, pane: r.pane }]
      case 'moving':
      case 'held-for-limit':
        return []
      default: {
        const never: never = quiet
        return never
      }
    }
  })
}

/**
 * Whether the run's latest window reading for this pane says `working`. Only a
 * pane that paints a status line has one, so a pane in another pool never
 * does, and its quiet is read off its signals alone.
 */
const readsWorking = (state: RunState, pane: PaneId): boolean =>
  state.readings.some(
    (r) => r.kind === 'reading' && r.source === pane && r.paneState === 'working',
  )
