/**
 * An `agent-blocked` fault whose task has since been abandoned is not a
 * question anybody can answer.
 *
 * 2026-09-23-local-night-restart started `luna-serverless-judgment` at event
 * 208 into a Codex update dialog, and raised `agent-blocked` about it at 210.
 * Forty-six seconds later the pane closed, and the run abandoned the task as
 * `pane-closed` (227) and released its lock (228). Nothing cleared the fault:
 * `agent-blocked` has no probe for `retest`, and `stillStands` could not read
 * it. So the run spent all ten retries on a pane that no longer existed and at
 * 433, eight minutes after the abandonment, put the `agent-blocked` prompt to
 * a helper, with `pane: (none)`, to answer a dialog on it.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Fault } from '../src/fault.js'
import { RECOVERY } from '../src/fault.js'
import type { Instant } from '../src/primitives.js'
import {
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  secs,
  taskId,
  zone,
} from '../src/primitives.js'

/** Event 210's instant. */
const RAISED: Instant = instant(1_790_136_606_332)
/** Event 227's, forty-six seconds on. */
const ABANDONED: Instant = instant(1_790_136_652_434)
/** Event 433's, when the prompt went out. */
const ASKED: Instant = instant(1_790_137_135_023)

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(RAISED + mins(600)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const LUNA = taskId('luna-serverless-judgment')

const blocked: Fault = {
  kind: 'agent-blocked',
  agent: 'luna-serverless-judgment',
  detail: 'it started into a dialog on w0P:p1 and is waiting for an answer',
  dialog:
    'Update available! 0.155.1 -> 0.156.0\n1. Update now\n2. Skip\n3. Skip until next version',
}

const BUDGET = RECOVERY['agent-blocked']
if (BUDGET.kind !== 'retry-then-escalate') throw new Error('unreachable')

/** Degraded on the blocked fault with every retry spent, which is where 433 was decided. */
const spent = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'degraded',
  fault: {
    fault: blocked,
    since: RAISED,
    attempts: Array.from({ length: BUDGET.upTo }, (_, i) => ({
      at: instant(RAISED + secs(30 * (i + 1))),
      what: `waited out backoff ${i + 1} and let the run try again`,
      result: 'the fault was still standing when the wait ended',
    })),
  },
  ...over,
})

const abandonedAt = (at: Instant): Partial<RunState> => ({
  abandoned: [{ task: LUNA, why: 'pane-closed', at }],
})

const stillRunning: Partial<RunState> = {
  running: [
    {
      task: {
        id: LUNA,
        budget: dollars(9),
        minutes: mins(35),
        lock: null,
        brief: 'queue/briefs/luna-serverless-judgment.md',
      },
      pane: paneId('w0P:p1'),
      since: RAISED,
    },
  ],
}

const asksBlocked = (state: RunState): boolean =>
  decide(state, ASKED).commands.some((c) => c.kind === 'wake' && c.prompt === 'agent-blocked')

const cleared = (events: readonly EventDraft[]) =>
  events.find((e) => e.kind === 'fault.cleared')

describe('a blocked task the run has since abandoned', () => {
  it('is not put to anybody as agent-blocked', () => {
    expect(asksBlocked(spent(abandonedAt(ABANDONED)))).toBe(false)
  })

  it('clears the fault and goes back to dispatching rather than escalating', () => {
    const decided = decide(spent(abandonedAt(ABANDONED)), ASKED)

    expect(decided.phase).toBe('dispatching')
    expect(cleared(decided.events)).toBeDefined()
  })

  it('says why on the line that clears it', () => {
    const line = cleared(decide(spent(abandonedAt(ABANDONED)), ASKED).events)

    expect(line?.kind === 'fault.cleared' ? line.why : undefined).toBe(
      'luna-serverless-judgment was abandoned (pane-closed) after it was found blocked, ' +
        'so there is no dialog left to answer',
    )
  })

  /** Without waiting out the rest of the budget on a pane that is gone. */
  it('clears it on the first tick that can see the abandonment', () => {
    const early = spent(abandonedAt(ABANDONED))
    const fresh: RunState = { ...early, fault: early.fault && { ...early.fault, attempts: [] } }

    expect(decide(fresh, instant(ABANDONED + secs(1))).phase).toBe('dispatching')
  })
})

describe('a blocked task the run has not abandoned', () => {
  it('still escalates as agent-blocked once the retries are spent', () => {
    expect(asksBlocked(spent(stillRunning))).toBe(true)
  })

  /**
   * An abandonment from before the raise is an earlier life of the row, and
   * says nothing about the dialog raised since.
   */
  it('still escalates when the abandonment came before the fault', () => {
    expect(asksBlocked(spent(abandonedAt(instant(RAISED - mins(5)))))).toBe(true)
  })

  /** Abandoned, started again, and blocked on the new pane: that dialog is real. */
  it('still escalates when the abandoned row is running again', () => {
    expect(asksBlocked(spent({ ...abandonedAt(ABANDONED), ...stillRunning }))).toBe(true)
  })
})

/**
 * The other way a blocked task ends: it finishes. 2026-09-25-midnight raised
 * `tpl-work-vault-and-intake` at 8274 and saw its sentinel at 8374; the fault
 * stood through ten retries and paged a helper at 8545 anyway. Luna's instants
 * stand in for that night's, because only their order matters here.
 */
describe('a blocked task that has since written its sentinel', () => {
  const wrote = (task = LUNA): Partial<RunState> => ({
    sentinels: [{ task, seenAt: ABANDONED, outcome: 'done', next: null }],
  })

  it('is not put to anybody as agent-blocked', () => {
    expect(asksBlocked(spent(wrote()))).toBe(false)
  })

  it('clears the fault and says why', () => {
    const decided = decide(spent(wrote()), ASKED)
    const line = cleared(decided.events)

    expect(decided.phase).toBe('dispatching')
    expect(line?.kind === 'fault.cleared' ? line.why : undefined).toBe(
      'luna-serverless-judgment wrote its sentinel (done) after it was found blocked, ' +
        'so there is no dialog left to answer',
    )
  })

  it('clears it on the first tick that can see the sentinel', () => {
    const early = spent(wrote())
    const fresh: RunState = { ...early, fault: early.fault && { ...early.fault, attempts: [] } }

    expect(decide(fresh, instant(ABANDONED + secs(1))).phase).toBe('dispatching')
  })

  /** The fault names one agent, and another task finishing answers nothing. */
  it('leaves the fault standing when the sentinel is some other task’s', () => {
    expect(asksBlocked(spent({ ...wrote(taskId('bravo')), ...stillRunning }))).toBe(true)
  })

  /** Written, started again, and blocked on the new pane: that dialog is real. */
  it('still escalates when the row is running again', () => {
    expect(asksBlocked(spent({ ...wrote(), ...stillRunning }))).toBe(true)
  })
})
