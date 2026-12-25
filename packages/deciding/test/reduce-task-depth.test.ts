import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import { absPath, clockFace, costPerPoint, dollars, eventId, instant, mins, paneId, percent, ruleId, taskId, zone } from '../src/primitives.js'

const NOW = instant(1_790_000_000_000)
const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(NOW + mins(600)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const TASK = taskId('depth-task')
const OTHER = taskId('other-task')
const row = (id: typeof TASK | typeof OTHER) => ({
  id,
  budget: dollars(5),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
})
const origin = { kind: 'core' as const, rule: ruleId('test') }
const caused = (id: string, at = NOW) => ({ id: eventId(id), at, origin, causedBy: null })
const withoutOptionalRows = () => {
  const state = { ...EMPTY_RUN_STATE(SEED), queue: [row(TASK)] }
  delete state.nudged
  delete state.limited
  delete state.heldRows
  delete state.resumed
  return state
}

describe('task reducer depth', () => {
  it('records optional start details and accounts only for wait not already charged', () => {
    const initial = EMPTY_RUN_STATE(SEED)
    const waiting = {
      ...initial,
      queue: [row(TASK)],
      runnerWaits: [{ task: TASK, pool: 'claude', chainIndex: 1, since: NOW, accountedSeconds: 20 }],
      asked: { 'nothing-fits': { since: NOW, asks: 1, landed: 0 } },
    }
    const event: Event = {
      ...caused('start'),
      kind: 'task.started',
      task: TASK,
      pane: paneId('wA:p1'),
      pool: 'claude',
      chainIndex: 2,
      waitedSeconds: 35,
    }

    const next = reduce(waiting, event)

    expect(next.started).toEqual([TASK])
    expect(next.firstStarts).toEqual([{ task: TASK, at: NOW }])
    expect(next.running[0]).toMatchObject({ task: { id: TASK }, pool: 'claude', chainIndex: 2, waitedSeconds: 35 })
    expect(next.runnerWaits).toEqual([])
    expect(next.poolStats).toMatchObject([{ pool: 'claude', waitedSeconds: 15, starts: [{ chainIndex: 2, count: 1 }] }])
    expect(next.nothingFits).toBeNull()
    expect(next.asked).toEqual({})
  })

  it('does not create pool stats for an unpooled start and keeps the first start', () => {
    const event: Event = {
      ...caused('start-again', instant(NOW + 1)),
      kind: 'task.started',
      task: TASK,
      pane: paneId('wA:p2'),
    }
    const initial = { ...EMPTY_RUN_STATE(SEED), queue: [row(TASK)], firstStarts: [{ task: TASK, at: NOW }] }

    const next = reduce(initial, event)

    expect(next.firstStarts).toEqual([{ task: TASK, at: NOW }])
    expect(next.running[0]).toMatchObject({ task: { id: TASK }, pane: 'wA:p2' })
    expect(next.poolStats).toEqual([])
  })
})

describe('held and finished tasks', () => {
  it('holds a task once until an unheld event removes it', () => {
    const held: Event = {
      ...caused('held'),
      kind: 'task.held',
      task: TASK,
      cwd: '/work/depth-task',
      file: 'AGENTS.md',
      why: 'directory is not trusted',
    }
    const heldAgain: Event = { ...caused('held-again', instant(NOW + 1)), ...held, id: eventId('held-again') }
    const unheld: Event = { ...caused('unheld', instant(NOW + 2)), kind: 'task.unheld', task: TASK }

    const once = reduce(EMPTY_RUN_STATE(SEED), held)
    const twice = reduce(once, heldAgain)

    expect(once.heldRows).toEqual([{ task: TASK, cwd: '/work/depth-task', file: 'AGENTS.md', why: 'directory is not trusted' }])
    expect(twice.heldRows).toEqual(once.heldRows)
    expect(reduce(twice, unheld).heldRows).toEqual([])
  })

  it('keeps the first sentinel observation while resolving the task', () => {
    const initial = {
      ...EMPTY_RUN_STATE(SEED),
      running: [
        {
          task: row(TASK),
          pane: paneId('wA:p1'),
          since: NOW,
        },
        {
          task: row(OTHER),
          pane: paneId('wB:p1'),
          since: NOW,
        },
      ],
    }
    const first: Event = {
      ...caused('sentinel-first'), kind: 'sentinel.seen', task: TASK, seenAt: NOW, outcome: 'done', next: 'next-task',
      checks: [{ kind: 'self-check', name: 'against the brief', result: 'passed' }],
    }
    const duplicate: Event = { ...caused('sentinel-again', instant(NOW + 2)), kind: 'sentinel.seen', task: TASK, seenAt: instant(NOW + 2), outcome: 'later', next: null }

    const once = reduce(initial, first)
    const twice = reduce(once, duplicate)

    expect(once.running.map((row) => row.task.id)).toEqual([OTHER])
    expect(twice.sentinels).toEqual([{
      task: TASK, seenAt: NOW, outcome: 'done', next: 'next-task',
      checks: [{ kind: 'self-check', name: 'against the brief', result: 'passed' }],
    }])
    expect(twice.world.finished).toContain(TASK)
  })
})

describe('pooled task starts folded from older state', () => {
  it('starts on a named pool at the default chain index', () => {
    const started: Event = {
      ...caused('pool-start'),
      kind: 'task.started',
      task: TASK,
      pane: paneId('wA:p3'),
      pool: 'claude',
    }

    expect(reduce(withoutOptionalRows(), started).poolStats).toMatchObject([
      { pool: 'claude', starts: [{ chainIndex: 0, count: 1 }], waitedSeconds: 0 },
    ])
  })
})

describe('optional task histories folded from older states', () => {
  it('initializes optional histories when older states do not have them', () => {
    const state = withoutOptionalRows()
    const nudge: Event = { ...caused('nudge'), kind: 'task.nudged', task: TASK, attempt: 1 }
    const limited: Event = {
      ...caused('limited'),
      kind: 'task.limited',
      task: TASK,
      pane: paneId('wA:p1'),
      resets: instant(NOW + mins(60)),
      until: instant(NOW + mins(61)),
      detail: 'usage limit',
    }
    const blockHeld: Event = {
      ...caused('block-held'),
      kind: 'block.held',
      task: TASK,
      pane: paneId('wA:p1'),
      window: 'five-hour',
      resets: instant(NOW + mins(60)),
      until: instant(NOW + mins(61)),
    }

    expect(reduce(state, nudge).nudged).toEqual([{ task: TASK, at: NOW }])
    expect(reduce(state, limited).limited).toEqual([
      { task: TASK, until: NOW + mins(61), owed: true, since: NOW, resetAt: NOW + mins(60) },
    ])
    expect(reduce(state, blockHeld).limited).toEqual([
      { task: TASK, until: NOW + mins(61), owed: false, since: NOW, resetAt: NOW + mins(60) },
    ])
  })

  it('initializes hold and resume histories when older states do not have them', () => {
    const state = withoutOptionalRows()
    const resumed: Event = {
      ...caused('resumed'),
      kind: 'pane.resumed_after_limit',
      task: TASK,
      pane: paneId('wA:p1'),
      reading: {
        kind: 'reading',
        percent: percent(0),
        resetFace: clockFace('5:00am'),
        weekPercent: percent(0),
        instrument: 'payload',
        source: paneId('wA:p1'),
        paneState: 'working',
        readAt: NOW,
      },
    }
    const held: Event = {
      ...caused('held'),
      kind: 'task.held',
      task: TASK,
      cwd: '/work/depth-task',
      file: 'AGENTS.md',
      why: 'directory is not trusted',
    }
    const unheld: Event = { ...caused('unheld'), kind: 'task.unheld', task: TASK }

    expect(reduce(state, resumed).resumed).toEqual([{ task: TASK, pane: 'wA:p1', at: NOW }])
    expect(reduce(state, held).heldRows).toEqual([
      { task: TASK, cwd: '/work/depth-task', file: 'AGENTS.md', why: 'directory is not trusted' },
    ])
    expect(reduce(state, unheld).heldRows).toEqual([])
  })
})

it('replays one checkpoint retry even with a repeated abandonment and a taken resume name', () => {
  const task = taskId('a'.repeat(32))
  const parent = { ...row(task), stateFile: absPath('/work/checkpoint') }
  const taken = row(taskId('a'.repeat(25) + '-resume'))
  const crash = {
    ...caused('crash'), kind: 'task.abandoned', task, why: 'agent-crashed',
    lastSignal: { kind: 'went-working', at: NOW },
  } as const
  const events: Event[] = [
    { ...caused('load'), kind: 'queue.loaded', tasks: [parent, taken] },
    { ...caused('start'), kind: 'task.started', task, pane: paneId('pane') },
    crash,
    { ...crash, id: eventId('duplicate') },
  ]
  const replay = () => events.reduce(reduce, EMPTY_RUN_STATE(SEED))
  const child = { ...parent, id: taskId('a'.repeat(23) + '-resume-2'), resumeOf: task }
  expect(replay().queue).toEqual([parent, taken, child])
  expect(replay().owed).toEqual([task, taken.id, child.id])
})
