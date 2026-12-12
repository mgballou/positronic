import type { Event, EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { mins, queueView, sourceId } from '../../../packages/deciding/src/index.js'

/** The `why` of a `task.held` for a row whose start was refused three times; `decide` skips it until it lifts. */
export const REFUSED_START_HOLD = 'start-refused'
/** How long a refused row waits after its third and fourth refusals before it is tried again. */
export const REFUSED_START_HOLD_SPAN = mins(10)
const FROM_REFUSED_START_GATE = { kind: 'source', source: sourceId('daemon-refused-start-gate') } as const

export type StartFailureAttempt = {
  readonly at: number
  readonly message?: string
  readonly code?: string
}

export type StartRowOutcome = 'queued' | 'starting' | 'started' | 'abandoned'

export type StartFailureState = {
  readonly rows: Readonly<Record<string, {
    readonly attempts: readonly StartFailureAttempt[]
    readonly outcome: StartRowOutcome
  }>>
  readonly abandonedStreak: number
  readonly harnessFault: boolean
  readonly streakFault: boolean
  readonly probeFailures: number
  readonly lastProbeAt: number
  readonly recapAttempts: Readonly<Record<string, number>>
  readonly recapTriggers: Readonly<Record<string, Event['id']>>
  readonly recapFailures: Readonly<Record<string, number>>
  readonly recapLastFailureAt: Readonly<Record<string, number>>
  readonly successfulSentinels?: readonly { readonly task: string; readonly pool: string; readonly at: number; readonly order: number }[]
  readonly refusalOrders?: Readonly<Record<string, number>>
}

export type RefusedStartRecovery =
  | { readonly kind: 'retry' }
  | { readonly kind: 'hold'; readonly until: number }
  | { readonly kind: 'abandon'; readonly why: 'prompt-never-landed' }
  | { readonly kind: 'escalate' }

/**
 * Decide the task-scoped second tier from the refusal history; no run-level hold is created.
 * A pane that exists when the row is asked about (right after the third refusal, or when a hold
 * lifts) sends the row down the existing terminal path, which closes that pane rather than adopt
 * it: a pane no start confirmed has no prompt the daemon knows landed.
 */
export function refusedStartRecovery(input: {
  readonly attempts: readonly StartFailureAttempt[]
  readonly now: number
  readonly paneExists: boolean
  readonly samePoolSentinel: boolean
}): RefusedStartRecovery {
  if (input.attempts.length < 3) return { kind: 'retry' }
  if (input.paneExists || !input.samePoolSentinel) return { kind: 'escalate' }
  if (input.attempts.length >= 5) return { kind: 'abandon', why: 'prompt-never-landed' }
  const lastFailure = input.attempts.at(-1)!
  const until = lastFailure.at + REFUSED_START_HOLD_SPAN
  return input.now < until ? { kind: 'hold', until } : { kind: 'retry' }
}

/**
 * Lift each refused-start hold whose ten minutes have passed, or whose row no
 * longer waits (it started, was abandoned, left the queue, or the harness probe
 * cleared its refusals). The next `decide` then proposes the row again, and
 * dispatch asks `refusedStartRecovery` once more. Returns whether the log changed.
 */
export async function liftRefusedStartHolds(input: {
  readonly state: RunState
  readonly startFailures: StartFailureState
  readonly now: Instant
  readonly append: (event: EventDraft) => Promise<unknown>
}): Promise<boolean> {
  const { state, startFailures, now, append } = input
  const waiting = new Set(queueView(state).filter((q) => q.kind === 'pending' && !state.started.includes(q.task.id)).map((q) => String(q.task.id)))
  let changed = false
  for (const hold of state.heldRows ?? []) {
    if (!hold.why.startsWith(REFUSED_START_HOLD)) continue
    const row = startFailures.rows[String(hold.task)]
    const last = row?.attempts.at(-1)
    const done = !waiting.has(String(hold.task)) || row === undefined || row.outcome === 'started' || row.outcome === 'abandoned'
    if (!done && last !== undefined && Number(now) < last.at + REFUSED_START_HOLD_SPAN) continue
    await append({ at: now, origin: FROM_REFUSED_START_GATE, causedBy: state.recent.at(-1)?.id ?? null, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    changed = true
  }
  return changed
}

/** Rebuild start retry state from the append-only run log. */
export function foldStartFailures(events: readonly Event[]): StartFailureState {
  const rows: Record<string, { attempts: StartFailureAttempt[]; outcome: StartRowOutcome }> = {}
  let abandonedStreak = 0
  let harnessFault = false
  let streakFault = false
  let probeFailures = 0
  let lastProbeAt = Number.NEGATIVE_INFINITY

  for (const event of events) {
    switch (event.kind) {
      case 'fault.raised':
        if (event.fault.kind === 'harness-unreachable' && event.fault.detail.startsWith('Task-start circuit breaker:')) {
          if (event.fault.detail.includes('task rows in a row')) streakFault = true
          else harnessFault = true
        }
        break
      case 'fault.cleared':
        if (harnessFault && event.why === 'Herdr answered the periodic start-failure probe') {
          harnessFault = false
          probeFailures = 0
          lastProbeAt = Number.NEGATIVE_INFINITY
          for (const row of Object.values(rows)) row.attempts = []
        }
        break
      case 'daemon.fault_observed':
        if (event.operation === 'task start fault probe') {
          probeFailures += 1
          lastProbeAt = Number(event.at)
        }
        break
      case 'task.starting':
        rows[String(event.task)] ??= { attempts: [], outcome: 'queued' }
        if (rows[String(event.task)]!.outcome !== 'abandoned') rows[String(event.task)]!.outcome = 'starting'
        break
      case 'task.start_attempt_failed': {
        const row = rows[String(event.task)] ??= { attempts: [], outcome: 'queued' }
        if (row.outcome === 'abandoned') break
        row.attempts.push({
          at: Number(event.at), message: event.message,
          ...(event.code === undefined ? {} : { code: event.code }),
        })
        row.outcome = 'queued'
        break
      }
      case 'task.started': {
        const row = rows[String(event.task)] ??= { attempts: [], outcome: 'queued' }
        if (row.outcome === 'abandoned') break
        row.attempts = []
        row.outcome = 'started'
        abandonedStreak = 0
        streakFault = false
        break
      }
      case 'task.start_failed': {
        const row = rows[String(event.task)] ??= { attempts: [], outcome: 'queued' }
        row.outcome = 'abandoned'
        abandonedStreak += 1
        if (abandonedStreak >= 3) streakFault = true
        break
      }
      // A usage limit ended its pane: the row is queued again and starts with a clean ladder.
      case 'task.limit_requeued':
        rows[String(event.task)] = { attempts: [], outcome: 'queued' }
        break
      case 'task.abandoned':
        rows[String(event.task)] ??= { attempts: [], outcome: 'queued' }
        rows[String(event.task)]!.outcome = 'abandoned'
        break
      case 'recap.failed':
        break
      default:
        break
    }
  }

  return {
    rows, abandonedStreak, harnessFault, streakFault, probeFailures, lastProbeAt,
    ...foldRefusalEvidence(events), ...foldRecapRetries(events),
  }
}

function foldRefusalEvidence(events: readonly Event[]): Pick<StartFailureState, 'successfulSentinels' | 'refusalOrders'> {
  const startedPools = new Map<string, string>()
  const successfulSentinels: Array<{ task: string; pool: string; at: number; order: number }> = []
  const refusalOrders: Record<string, number> = {}
  let order = 0

  for (const event of events) {
    order += 1
    if (event.kind === 'task.start_attempt_failed') {
      refusalOrders[String(event.task)] ??= order
    } else if (event.kind === 'task.started') {
      if (event.pool !== undefined) startedPools.set(String(event.task), event.pool)
      delete refusalOrders[String(event.task)]
    } else if (event.kind === 'fault.cleared' && event.why === 'Herdr answered the periodic start-failure probe') {
      // The probe clears every refusal ladder, so the next refusal starts a fresh order.
      for (const task of Object.keys(refusalOrders)) delete refusalOrders[task]
    } else if (event.kind === 'sentinel.seen') {
      const pool = startedPools.get(String(event.task))
      if (pool !== undefined) successfulSentinels.push({ task: String(event.task), pool, at: Number(event.seenAt), order })
    }
  }

  return { successfulSentinels, refusalOrders }
}

function foldRecapRetries(events: readonly Event[]): Pick<StartFailureState,
  'recapAttempts' | 'recapTriggers' | 'recapFailures' | 'recapLastFailureAt'> {
  const recapAttempts: Record<string, number> = {}
  const recapTriggers: Record<string, Event['id']> = {}
  const recapFailures: Record<string, number> = {}
  const recapLastFailureAt: Record<string, number> = {}
  let activeRecap: string | undefined

  for (const event of events) {
    if (event.kind === 'recap.publishing') {
      activeRecap = event.recap
      if (event.causedBy !== null) {
        const trigger = String(event.causedBy)
        recapAttempts[trigger] = (recapAttempts[trigger] ?? 0) + 1
        recapTriggers[event.recap] = event.causedBy
      }
    } else if (event.kind === 'daemon.fault_observed' && event.operation === 'recap publication' && activeRecap !== undefined) {
      recapFailures[activeRecap] = (recapFailures[activeRecap] ?? 0) + 1
      recapLastFailureAt[activeRecap] = Number(event.at)
    } else if (event.kind === 'recap.published') {
      recapFailures[event.recap] = 0
      recapLastFailureAt[event.recap] = Number.NEGATIVE_INFINITY
      activeRecap = undefined
    }
  }

  return { recapAttempts, recapTriggers, recapFailures, recapLastFailureAt }
}

