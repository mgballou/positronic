import { describe, expect, it } from 'vitest'

import type { Event, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import {
  answered,
  askForgotten,
  claimedOver,
  continuedFrom,
  countStart,
  firstStart,
  fromTheQueueFile,
  owedAfterEdit,
  owedWith,
  pathIn,
  queueEmptyVoid,
  recordAsk,
  runningWith,
  settledPut,
  started,
  titleOf,
  waitFor,
  withSignal,
  withSpend,
  withStat,
} from '../src/reduce/helpers.js'
import { BLOCKED_NEEDS_PERSON, shadowReport } from '../src/typed-decision.js'
import { costPerPoint, dollars, eventId, instant, laneId, lockId, mins, paneId, percent, ruleId, runId, sourceId, taskId, zone } from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import { QUEUE_FILE_SOURCE } from '../src/queue.js'

const AT = instant(1_787_461_650_000)
const LATER = instant(1_787_461_651_000)
const ONE = taskId('one')
const TWO = taskId('two')
const ORIGIN = { kind: 'core', rule: ruleId('test') } as const
const SEED = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: LATER,
  concurrency: 2,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const STATE = EMPTY_RUN_STATE(SEED)
const task: Task = {
  id: ONE,
  budget: dollars(4),
  minutes: mins(10),
  lock: lockId('gpu'),
  brief: 'queue/briefs/one.md',
}
const eventBase = (id: string) => ({ id: eventId(id), at: AT })

describe('reduce helpers', () => {
  it('keeps owed task names unique and ordered as edits arrive', () => {
    expect(owedWith([ONE], [TWO, ONE])).toEqual([ONE, TWO])
    expect(owedAfterEdit([ONE], { kind: 'add', task: task, origin: ORIGIN })).toEqual([ONE])
    expect(owedAfterEdit([ONE, TWO], { kind: 'drop', task: ONE, why: 'withdrawn', origin: ORIGIN })).toEqual([TWO])
    expect(owedAfterEdit([ONE], { kind: 'reorder', order: [ONE], origin: ORIGIN })).toEqual([ONE])
  })

  it('recognizes the queue file origin and only pays a matching continuation debt', () => {
    expect(fromTheQueueFile({ kind: 'source', source: QUEUE_FILE_SOURCE })).toBe(true)
    expect(fromTheQueueFile({ kind: 'source', source: sourceId('other') })).toBe(false)
    expect(fromTheQueueFile({ kind: 'human', via: 'chat' })).toBe(false)

    const limited: RunState['limited'] = [
      { task: ONE, until: LATER, owed: true },
      { task: TWO, until: LATER, owed: true },
    ]
    expect(continuedFrom({ ...STATE, limited }, { prompt: 'continue-after-limit', to: 'one', at: instant(7) })).toEqual({
      limited: [
        { task: ONE, until: LATER, owed: false, continuedAt: instant(7) },
        { task: TWO, until: LATER, owed: true },
      ],
    })
    expect(continuedFrom({ ...STATE, limited }, { prompt: 'quiet-task', to: 'one', at: instant(7) })).toEqual({})
    const legacyState = { ...STATE }
    delete legacyState.limited
    expect(continuedFrom(legacyState, { prompt: 'continue-after-limit', to: 'one', at: instant(7) })).toEqual({})
  })

  it('adds or updates task measurements and interprets only string paths', () => {
    const signal = { kind: 'file-changed', at: AT } as const
    expect(withSignal([], ONE, signal)).toEqual([{ task: ONE, signals: [signal] }])
    expect(withSignal([{ task: ONE, signals: [signal] }], ONE, signal)[0]?.signals).toHaveLength(2)

    const measured = { kind: 'measured', dollars: dollars(2), from: 'pane', at: AT } as const
    const revised = { ...measured, dollars: dollars(3) }
    expect(withSpend([], ONE, measured)).toEqual([{ task: ONE, spend: measured }])
    expect(withSpend([{ task: ONE, spend: measured }], ONE, revised)).toEqual([{ task: ONE, spend: revised }])
    expect(withSpend([{ task: TWO, spend: measured }, { task: ONE, spend: measured }], ONE, revised)).toEqual([
      { task: TWO, spend: measured },
      { task: ONE, spend: revised },
    ])

    expect(pathIn({ path: 'assets/one.json' })).toBe('assets/one.json')
    expect(pathIn({ path: 7 })).toBeNull()
    expect(pathIn({ other: 'value' })).toBeNull()
    expect(pathIn(null)).toBeNull()
    expect(pathIn('assets/one.json')).toBeNull()
  })
})

describe('reduce helper history', () => {
  it('retains first starts, counts each ask, and settles only a prompt in flight', () => {
    expect(started([], ONE)).toEqual([ONE])
    expect(started([ONE], ONE)).toEqual([ONE])
    expect(firstStart(undefined, ONE, AT)).toEqual([{ task: ONE, at: AT }])
    expect(firstStart([{ task: ONE, at: AT }], ONE, LATER)).toEqual([{ task: ONE, at: AT }])

    expect(recordAsk({}, { prompt: 'queue-empty', at: AT }, true)).toEqual({
      'queue-empty': { since: AT, asks: 1, landed: 1 },
    })
    expect(recordAsk({ 'queue-empty': { since: AT, asks: 1, landed: 1 } }, { prompt: 'queue-empty', at: LATER }, false)).toEqual({
      'queue-empty': { since: AT, asks: 2, landed: 1 },
    })
    const putting = { ...STATE, putting: ['queue-empty', 'quiet-task'] as const }
    expect(settledPut(putting, 'quiet-task')).toEqual(['queue-empty'])
    expect(settledPut(putting, 'agent-blocked')).toEqual(['queue-empty', 'quiet-task'])
  })
})

describe('reduce helper recovery and projections', () => {
  it('accounts for interrupted prompts, open publishes, forgotten asks, and run titles', () => {
    const open: RunState = {
      ...STATE,
      putting: ['queue-empty'],
      publishing: { kind: 'midnight', at: AT, interrupted: false },
    }
    expect(claimedOver(open, LATER)).toEqual({
      asked: { 'queue-empty': { since: LATER, asks: 1, landed: 1 } },
      putting: [],
      publishing: { kind: 'midnight', at: AT, interrupted: true },
    })
    expect(claimedOver({ ...open, recap: { kind: 'midnight', at: AT, delivered: false, answered: false } }, LATER).publishing).toEqual(open.publishing)
    expect(claimedOver({ ...STATE, publishing: null }, LATER).publishing).toBeNull()

    expect(askForgotten({ 'queue-empty': { since: AT, asks: 2, landed: 1 }, 'quiet-task': { since: AT, asks: 1, landed: 0 } }, 'queue-empty')).toEqual({
      'quiet-task': { since: AT, asks: 1, landed: 0 },
    })
    expect(queueEmptyVoid({ ...STATE, asked: { 'queue-empty': { since: AT, asks: 1, landed: 0 } } })).toEqual({ asked: {} })
    expect(titleOf({ ...eventBase('claim'), kind: 'run.claimed', origin: ORIGIN, causedBy: null, runId: runId('run'), lane: laneId('night'), title: 'custom' })).toBe('custom')
    expect(titleOf({ ...eventBase('old-claim'), kind: 'run.claimed', origin: ORIGIN, causedBy: null, runId: runId('run'), lane: laneId('night'), title: '' })).toBe('night')
  })

  it('projects running tasks, pool statistics, waits, and escalation answers', () => {
    expect(runningWith(STATE, TWO, paneId('pane'), AT)).toEqual([])
    expect(runningWith({ ...STATE, queue: [task] }, ONE, paneId('pane'), AT, { pool: 'gpu' })).toEqual([
      { task, pane: paneId('pane'), since: AT, pool: 'gpu' },
    ])
    expect(waitFor([{ task: ONE, pool: 'gpu', chainIndex: 1, since: AT, accountedSeconds: 0 }], ONE)?.pool).toBe('gpu')
    expect(waitFor([], ONE)).toBeUndefined()

    const stat = { pool: 'gpu', starts: [], waitedSeconds: 0, saturationFalls: 0, faultFalls: 0 } as const
    expect(withStat([], 'gpu', (value) => countStart(value, 0))).toEqual([{ ...stat, starts: [{ chainIndex: 0, count: 1 }] }])
    expect(withStat([{ ...stat, starts: [{ chainIndex: 0, count: 1 }] }], 'gpu', (value) => countStart(value, 0))).toEqual([
      { ...stat, starts: [{ chainIndex: 0, count: 2 }] },
    ])
    expect(withStat([{ ...stat, pool: 'cpu' }, { ...stat, starts: [{ chainIndex: 0, count: 1 }] }], 'gpu', (value) => countStart(value, 0))).toEqual([
      { ...stat, pool: 'cpu' },
      { ...stat, starts: [{ chainIndex: 0, count: 2 }] },
    ])
    expect(countStart(stat, 2).starts).toEqual([{ chainIndex: 2, count: 1 }])
    expect(countStart({ ...stat, starts: [{ chainIndex: 0, count: 1 }] }, 2).starts).toEqual([
      { chainIndex: 0, count: 1 },
      { chainIndex: 2, count: 1 },
    ])

    const answer = { kind: 'stuck', at: LATER, why: 'needs attention', needsHim: true } as const
    expect(answered(STATE, answer)).toBe(STATE)
    const priorAnswer = { kind: 'rejected', at: AT, detail: 'proposal was declined' } as const
    const escalation: RunState = {
      ...STATE,
      escalation: { prompt: 'agent-blocked', since: AT, asks: 1, malformed: 0, answers: [priorAnswer] },
    }
    expect(answered(escalation, answer).escalation?.answers).toEqual([priorAnswer, answer])
    expect(escalation.escalation?.answers).toEqual([priorAnswer])
  })
})

describe('typed decisions', () => {
  const shadowed = (id: string, primary: boolean, shadow: boolean | null): Event => ({
    ...eventBase(id),
    kind: 'decision.shadowed',
    question: 'blocked-needs-person',
    observation: { task: 'task', pane: 'pane', block: 'choice', text: 'Pick one', options: 2 },
    primary: { kind: 'noul', value: primary, probability: 1 },
    shadow: shadow === null ? null : { kind: 'noul', value: shadow, probability: 0.8 },
  })

  it('keeps the stable blocked-pane question and counts only shadow consultations', () => {
    expect(BLOCKED_NEEDS_PERSON).toEqual({
      kind: 'noul',
      id: 'blocked-needs-person',
      prompt: 'Does this blocked pane need a person to answer it?',
    })
    const claimed: Event = {
      ...eventBase('claim'),
      kind: 'run.claimed',
      origin: ORIGIN,
      causedBy: null,
      runId: runId('run'),
      lane: laneId('night'),
      title: 'night',
    }
    expect(shadowReport([claimed, shadowed('same', true, true), shadowed('different', false, true), shadowed('unanswered', false, null)])).toEqual({
      consultations: 3,
      agreements: 1,
      disagreements: 1,
      shadowNoWhenPrimaryYes: 0,
    })
    expect(shadowReport([shadowed('false-negative', true, false)])).toEqual({
      consultations: 1,
      agreements: 0,
      disagreements: 1,
      shadowNoWhenPrimaryYes: 1,
    })
  })
})
