/**
 * An `agent-blocked` fault on the usage-limit menu is not a question anybody
 * can answer once the run has resumed that pane.
 *
 * On 27 September `agent-blocked-amara-landmark` was raised off the
 * `/rate-limit-options` menu while the week read 99%, and escalated during the
 * banked reset. The pane had been resumed before the helper answered. A retired
 * agent already cleared its block; a resumed one did not, because the task is
 * running and stays running, which is exactly the case `endedSinceBlocked`
 * leaves standing.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Fault } from '../src/fault.js'
import { RECOVERY } from '../src/fault.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  secs,
  taskId,
  zone,
} from '../src/primitives.js'
import { reduce } from '../src/reduce.js'

const RAISED: Instant = instant(1_790_136_606_332)
const RESUMED: Instant = instant(RAISED + mins(10))
const ASKED: Instant = instant(RAISED + mins(12))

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

const AMARA = taskId('amara-landmark-refit')
const PANE = paneId('w19W:p1')

const blocked: Fault = {
  kind: 'agent-blocked',
  agent: 'amara-landmark-refit',
  detail: `it stopped at a dialog on ${PANE} with the task unfinished and is waiting for an answer`,
  dialog: [
    '/rate-limit-options',
    'What do you want to do?',
    '1. Stop and wait for limit to reset',
    '2. Wait here, then continue automatically at Sep 29 at 5am',
    '3. Upgrade your plan',
  ].join('\n'),
}

const BUDGET = RECOVERY['agent-blocked']
if (BUDGET.kind !== 'retry-then-escalate') throw new Error('unreachable')

/** Degraded on the blocked fault with every retry spent, and the task running. */
const spent = (): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'degraded',
  running: [
    {
      task: {
        id: AMARA,
        budget: dollars(9),
        minutes: mins(35),
        lock: null,
        brief: 'queue/briefs/amara-landmark-refit.md',
      },
      pane: PANE,
      since: instant(RAISED - mins(30)),
    },
  ],
  fault: {
    fault: blocked,
    since: RAISED,
    attempts: Array.from({ length: BUDGET.upTo }, (_, i) => ({
      at: instant(RAISED + secs(30 * (i + 1))),
      what: `waited out backoff ${i + 1} and let the run try again`,
      result: 'the fault was still standing when the wait ended',
    })),
  },
})

/** The run's own resume line, folded the way a replay folds it. */
const resumedAt = (at: Instant, task = AMARA, pane = PANE): RunState =>
  reduce(spent(), {
    id: eventId('e1'),
    at,
    kind: 'pane.resumed_after_limit',
    task,
    pane,
    reading: {
      kind: 'reading',
      percent: percent(0),
      resetFace: clockFace('5:00am'),
      weekPercent: percent(0),
      instrument: 'payload',
      source: paneId('wC:p1'),
      paneState: 'working',
      readAt: at,
    },
  })

const asksBlocked = (state: RunState): boolean =>
  decide(state, ASKED).commands.some((c) => c.kind === 'wake' && c.prompt === 'agent-blocked')

const cleared = (events: readonly EventDraft[]) =>
  events.find((e) => e.kind === 'fault.cleared')

describe('a blocked pane the run has since resumed after the limit', () => {
  it('clears the fault and goes back to dispatching rather than escalating', () => {
    const decided = decide(resumedAt(RESUMED), ASKED)

    expect(decided.phase).toBe('dispatching')
    expect(cleared(decided.events)).toBeDefined()
    expect(decided.events.some((e) => e.kind === 'fault.escalated')).toBe(false)
    expect(asksBlocked(resumedAt(RESUMED))).toBe(false)
  })

  it('says why on the line that clears it', () => {
    const line = cleared(decide(resumedAt(RESUMED), ASKED).events)

    expect(line?.kind === 'fault.cleared' ? line.why : undefined).toBe(
      `amara-landmark-refit was resumed on ${PANE} after the limit lifted, ` +
        'so there is no dialog left to answer',
    )
  })
})

describe('a blocked pane the run has not resumed', () => {
  it('still escalates as agent-blocked once the retries are spent', () => {
    expect(asksBlocked(spent())).toBe(true)
  })

  /** The fault names one agent, and another pane coming back answers nothing. */
  it('still escalates when the resume is some other task’s', () => {
    expect(
      asksBlocked(resumedAt(RESUMED, taskId('ch-serve-on-the-desk'), paneId('w19N:p1'))),
    ).toBe(true)
  })

  /**
   * A resume from before the raise is an earlier menu: the pane came back, then
   * stopped again, and the dialog raised since is a real one.
   */
  it('still escalates when the resume came before the fault', () => {
    expect(asksBlocked(resumedAt(instant(RAISED - mins(5))))).toBe(true)
  })
})
