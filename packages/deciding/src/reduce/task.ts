const clearPromptRetries = (state: RunState, task: RunState['started'][number]): Pick<RunState, 'rowPromptRetries'> =>
  state.rowPromptRetries === undefined ? {} : {
    rowPromptRetries: state.rowPromptRetries.filter((retry) => retry.task !== task),
  }

/** A task's life in the run: started, adopted, nudged, limited, held, abandoned, finished. */

import { AGENT_NAME_MAX } from '../names.js'
import { taskId } from '../primitives.js'
import type { Instant, TaskId } from '../primitives.js'
import type { SentinelRecord } from '../completion.js'
import type { RunState } from '../event.js'
import type { EventOf } from './fold.js'
import { withoutRefusal } from './no-room.js'
import {
  askForgotten,
  countStart,
  firstStart,
  owedWith,
  runningWith,
  started,
  waitFor,
  withSignal,
  withStat,
} from './helpers.js'

// New work starts another quiet spell. A usage-limit continue keeps its own recovery path.
function clearQuietRefusal(state: RunState, task: TaskId, at: Instant): Pick<RunState, 'rowPromptRetries'> {
  return state.rowPromptRetries === undefined ? {} : {
    rowPromptRetries: state.rowPromptRetries.filter(retry =>
      retry.task !== task || retry.prompt !== 'quiet-task' || retry.lastAt >= at),
  }
}

/**
 * A start is the run moving, so a standstill it had said is over — and the
 * question it put is void with it. If the run stops again it has a new
 * standstill to report, and it says that one once too.
 */
export function taskStarted(state: RunState, base: RunState, event: EventOf<'task.started'>): RunState {
  const priorWait = waitFor(state.runnerWaits, event.task)
  const additionalWait = Math.max(
    0,
    (event.waitedSeconds ?? 0) - (priorWait?.accountedSeconds ?? 0),
  )
  return {
    ...withoutRefusal(base, event.task),
    ...clearPromptRetries(state, event.task),
    started: started(state.started, event.task),
    firstStarts: firstStart(state.firstStarts, event.task, event.at),
    running: runningWith(state, event.task, event.pane, event.at, {
      ...(event.model == null ? {} : { model: event.model }),
      ...(event.pool === undefined ? {} : { pool: event.pool }),
      ...(event.chainIndex === undefined ? {} : { chainIndex: event.chainIndex }),
      ...(event.waitedSeconds === undefined ? {} : { waitedSeconds: event.waitedSeconds }),
    }),
    runnerWaits: state.runnerWaits.filter((w) => w.task !== event.task),
    poolStats:
      event.pool === undefined
        ? state.poolStats
        : withStat(state.poolStats, event.pool, (stat) => ({
            ...countStart(stat, event.chainIndex ?? 0),
            waitedSeconds: stat.waitedSeconds + additionalWait,
          })),
    nothingFits: null,
    asked: askForgotten(state.asked, 'nothing-fits'),
    ...(state.idlePoolsAsked === undefined || event.pool === undefined
      ? {}
      : { idlePoolsAsked: state.idlePoolsAsked.filter((pool) => !poolAndParents(event.pool!, state).includes(pool)) }),
  }
}

/** The pool a row started in and every pool above it: none of them is idle now. */
function poolAndParents(pool: string, state: RunState): readonly string[] {
  const chain = [pool]
  let parent = state.pools?.[pool]?.parent
  while (parent !== undefined && !chain.includes(parent)) {
    chain.push(parent)
    parent = state.pools?.[parent]?.parent
  }
  return chain
}

/**
 * §7 row 8. The task rejoins `running` carrying the queue's `Task`, so its
 * budget is back inside `remainingCommitment` — that is what *"budget
 * re-attached"* means here, rather than a field being copied. Recording the
 * adoption is what stops the run adopting the same agent every tick.
 */
export function taskAdopted(state: RunState, base: RunState, event: EventOf<'task.adopted'>): RunState {
  return {
    ...base,
    ...clearPromptRetries(state, event.task),
    started: started(state.started, event.task),
    firstStarts: firstStart(state.firstStarts, event.task, event.at),
    adopted: started(state.adopted, event.task),
    running: runningWith(state, event.task, event.pane, event.at),
  }
}

export function taskNudged(state: RunState, base: RunState, event: EventOf<'task.nudged'>): RunState {
  return {
    ...base,
    nudged: [...(state.nudged ?? []), { task: event.task, at: event.at }],
  }
}

export function taskLimited(state: RunState, base: RunState, event: EventOf<'task.limited'>): RunState {
  return {
    ...base,
    limited: [
      ...(state.limited ?? []),
      { task: event.task, until: event.until, owed: true, since: event.at,
        ...(event.pool === undefined ? {} : { pool: event.pool }),
        ...(event.guessed === undefined ? { resetAt: event.resets } : { guessed: event.guessed }) },
    ],
  }
}

/** Only the last sighting counts, so one is kept per task. */
export function taskBackgroundSeen(state: RunState, base: RunState, event: EventOf<'task.background_seen'>): RunState {
  return {
    ...base,
    ...clearQuietRefusal(state, event.task, event.at),
    background: [...(state.background ?? []).filter((seen) => seen.task !== event.task), { task: event.task, at: event.at }],
  }
}

/**
 * A row whose pane died on a limit gives its slot back and is startable again.
 * Its signals, nudge and background sighting go too: the next pane is judged on
 * what it does. The hold stays as the record that a limit stopped it, which its
 * restart is told.
 */
export function taskLimitRequeued(state: RunState, base: RunState, event: EventOf<'task.limit_requeued'>): RunState {
  return {
    ...base,
    ...clearPromptRetries(state, event.task),
    started: state.started.filter((task) => task !== event.task),
    running: state.running.filter((row) => row.task.id !== event.task),
    signals: state.signals.filter((entry) => entry.task !== event.task),
    ...(state.nudged === undefined ? {} : { nudged: state.nudged.filter((nudge) => nudge.task !== event.task) }),
    ...(state.background === undefined ? {} : { background: state.background.filter((seen) => seen.task !== event.task) }),
    limited: (state.limited ?? []).some((hold) => hold.task === event.task)
      ? (state.limited ?? []).map((hold) => hold.task === event.task ? { ...hold, owed: false } : hold)
      : [...(state.limited ?? []), { task: event.task, until: event.at, owed: false, since: event.at }],
  }
}

/**
 * The pool is open again: its holds end now, and only the row already working is
 * owed nothing. A hold the same row left on another pool stands, or that pool
 * would open before its reset.
 */
export function taskLimitLifted(state: RunState, base: RunState, event: EventOf<'task.limit_lifted'>): RunState {
  return {
    ...base,
    ...(state.rowPromptRetries === undefined ? {} : {
      rowPromptRetries: state.rowPromptRetries.filter((retry) =>
        retry.task !== event.task || retry.prompt !== 'continue-after-limit'),
    }),
    limited: (state.limited ?? []).map((hold) => {
      if (hold.pool === undefined ? hold.task !== event.task : hold.pool !== event.pool) return hold
      return {
        ...hold,
        until: hold.until > event.at ? event.at : hold.until,
        owed: hold.task === event.task ? false : hold.owed,
      }
    }),
  }
}

// Derive the child from the abandonment itself. A restart between releasing
// the pane and the next dispatch cannot lose the retry or create a second one.
function continuation(state: RunState, event: EventOf<'task.abandoned'>) {
  const row = state.running.find((r) => r.task.id === event.task)?.task
  if (row?.stateFile === undefined || row.resumeOf !== undefined ||
      event.why === 'already-finished' || event.why === 'start-failed' ||
      state.abandoned.some((a) => a.task === event.task)) return null

  const taken = new Set([...state.queue.map((t) => t.id), ...state.started, ...state.world.finished])
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? '-resume' : `-resume-${attempt}`
    const id = taskId(row.id.slice(0, AGENT_NAME_MAX - suffix.length) + suffix)
    if (!taken.has(id)) return { ...row, id, resumeOf: row.id }
  }
}

export function taskAbandoned(state: RunState, base: RunState, event: EventOf<'task.abandoned'>): RunState {
  const child = continuation(state, event)
  return {
    ...withoutRefusal(base, event.task),
    ...(child === null ? {} : { queue: [...state.queue, child], owed: owedWith(state.owed, [child.id]) }),
    ...clearPromptRetries(state, event.task),
    running: state.running.filter((r) => r.task.id !== event.task),
    abandoned: [...state.abandoned, { task: event.task, why: event.why, at: event.at }],
  }
}

export function taskStartFailed(state: RunState, base: RunState, event: EventOf<'task.start_failed'>): RunState {
  return state.abandoned.some((item) => item.task === event.task)
    ? base
    : { ...base, abandoned: [...state.abandoned, { task: event.task, why: 'start-failed', at: event.at }] }
}

/** Held once, by task, while the hold stands; `decide` skips it meanwhile. */
export function taskHeld(state: RunState, base: RunState, event: EventOf<'task.held'>): RunState {
  return (state.heldRows ?? []).some((h) => h.task === event.task)
    ? base
    : {
        ...withoutRefusal(base, event.task),
        heldRows: [
          ...(state.heldRows ?? []),
          { task: event.task, cwd: event.cwd, file: event.file, why: event.why },
        ],
      }
}

export function taskUnheld(state: RunState, base: RunState, event: EventOf<'task.unheld'>): RunState {
  return {
    ...base,
    heldRows: (state.heldRows ?? []).filter((h) => h.task !== event.task),
  }
}

/**
 * The task is running and waits. It is held, so it is not read as quiet,
 * and nothing is owed: the observer resumes or raises the menu itself.
 */
export function blockHeld(state: RunState, base: RunState, event: EventOf<'block.held'>): RunState {
  return {
    ...base,
    limited: [
      ...(state.limited ?? []),
      { task: event.task, until: event.until, owed: false, since: event.at, resetAt: event.resets },
    ],
  }
}

/**
 * The task stays running, as for `block.ignored`. What changes is that a
 * block raised off the menu has stopped being one, and `endedSinceBlocked`
 * needs this line to tell.
 */
export function paneResumedAfterLimit(
  state: RunState,
  base: RunState,
  event: EventOf<'pane.resumed_after_limit'>,
): RunState {
  return {
    ...base,
    resumed: [
      ...(state.resumed ?? []),
      { task: event.task, pane: event.pane, at: event.at },
    ],
  }
}

/**
 * §5.2 — **a sentinel outranks run state.** It resolves the task whatever
 * else was recorded about it, because a supervisor that dies stops writing
 * run state while agents keep writing sentinels. The first observation is
 * the one kept; a second sighting of the same file is not a second finish.
 */
export function sentinelSeen(state: RunState, base: RunState, event: EventOf<'sentinel.seen'>): RunState {
  const seen = state.sentinels.some((s) => s.task === event.task)
  const record: SentinelRecord = {
    task: event.task,
    seenAt: event.seenAt,
    outcome: event.outcome,
    next: event.next,
    ...(event.produced === undefined ? {} : { produced: event.produced }),
    ...(event.checks === undefined ? {} : { checks: event.checks }),
    ...(event.status === undefined ? {} : { status: event.status }),
  }
  return {
    ...base,
    ...clearPromptRetries(state, event.task),
    sentinels: seen ? state.sentinels : [...state.sentinels, record],
    running: state.running.filter((r) => r.task.id !== event.task),
    world: {
      ...state.world,
      finished: started(state.world.finished, event.task),
      ...(seen || event.status === 'blocked' || event.verdict === undefined ? {} : {
        verdicts: [...(state.world.verdicts ?? []), { task: event.task, verdict: event.verdict }],
      }),
    },
  }
}

export function signalSeen(state: RunState, base: RunState, event: EventOf<'signal.seen'>): RunState {
  return {
    ...base,
    signals: withSignal(state.signals, event.task, event.signal),
    ...clearQuietRefusal(state, event.task, event.signal.at),
  }
}
