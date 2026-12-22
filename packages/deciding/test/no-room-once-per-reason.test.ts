/**
 * **`run.no_room` is written when a row's reason changes, not on every tick.**
 *
 * A line for every waiting row on every tick repeats one reason all night, and
 * the lines that matter, a reason changing, drown in the pile.
 *
 * A row's reason is the refusal and what names it: the lock and who holds it,
 * the pool and the limit that holds the pool. Headroom, commitment and
 * shortfall move with every reading and are not part of it; the event that
 * was written keeps the figures from the tick the reason started.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Event, EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  lockId,
  mins,
  paneId,
  percent,
  ruleId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'
import { reduce } from '../src/reduce.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const NOW: Instant = instant(1_787_461_650_000)
const TICK = 25_000

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const GPU = lockId('gpu')
const FIRST = taskId('first-holder')
const SECOND = taskId('second-holder')
const WAITING = taskId('waits-on-the-lock')
const OTHER = taskId('waits-as-well')

const row = (id: ReturnType<typeof taskId>, lock: ReturnType<typeof lockId> | null = GPU): Task => ({
  id,
  budget: dollars(2),
  minutes: mins(30),
  lock,
  brief: 'queue/briefs/x.md',
})

const reading = (spent: number): readonly WindowReading[] => [
  {
    kind: 'reading',
    percent: percent(spent),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('wG:p1'),
    paneState: 'working',
  },
]

const stateWith = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: reading(42),
  ...over,
})

/** A lane where `holder` has the lock and the rows named wait on it. */
const lane = (holder: ReturnType<typeof taskId>, waiting: readonly Task[]): RunState =>
  stateWith({
    queue: [row(holder), ...waiting],
    started: [holder],
    running: [{ task: row(holder), pane: paneId('wG:p1'), since: instant(NOW - mins(5)) }],
    locks: [{ lock: GPU, by: holder }],
  })

let seq = 0
const stamped = (draft: EventDraft): Event => {
  seq += 1
  return { ...draft, id: eventId(String(seq).padStart(12, '0')) } as Event
}

/** One tick: what `decide` writes at `at`, and the state after the daemon appends it. */
function tick(state: RunState, at: Instant) {
  const events = decide(state, at).events
  return { events, state: events.reduce((s, draft) => reduce(s, stamped(draft)), state) }
}

const noRoom = (events: readonly EventDraft[]) =>
  events.filter((e): e is Extract<EventDraft, { kind: 'run.no_room' }> => e.kind === 'run.no_room')

describe('a line written before `holder` existed', () => {
  it('folds as a refusal with no holder', () => {
    const old = { id: eventId('1'), at: NOW, origin: { kind: 'schedule' }, causedBy: null, kind: 'run.no_room', task: WAITING, why: 'no-room', headroom: null, committed: 0, shortfall: 1 }
    const state = reduce(lane(FIRST, [row(WAITING)]), old as unknown as Event)
    expect(state.noRoom?.map((said) => said.key)).toEqual([JSON.stringify(['no-room', null, null, null])])
  })
})

describe('a refusal is written when its reason changes', () => {
  it('writes the first refusal of each waiting row', () => {
    const { events } = tick(lane(FIRST, [row(WAITING), row(OTHER)]), NOW)
    expect(noRoom(events).map((e) => String(e.task))).toEqual([String(WAITING), String(OTHER)])
  })

  it('writes nothing on a later tick with the same reasons', () => {
    let state = lane(FIRST, [row(WAITING), row(OTHER)])
    state = tick(state, NOW).state
    for (let n = 1; n <= 5; n += 1) {
      const next = tick(state, instant(NOW + n * TICK))
      expect(noRoom(next.events)).toEqual([])
      state = next.state
    }
  })

  it('stays quiet while the figures move and the reason does not', () => {
    const first = tick(lane(FIRST, [row(WAITING)]), NOW)
    const later = tick({ ...first.state, readings: reading(47) }, instant(NOW + TICK))
    expect(noRoom(later.events)).toEqual([])
  })

  it('writes again when another task takes the lock', () => {
    const first = tick(lane(FIRST, [row(WAITING)]), NOW)
    const swapped: RunState = {
      ...first.state,
      queue: [row(SECOND), row(WAITING)],
      started: [SECOND],
      running: [{ task: row(SECOND), pane: paneId('wG:p2'), since: NOW }],
      locks: [{ lock: GPU, by: SECOND }],
    }
    const later = tick(swapped, instant(NOW + TICK))
    expect(noRoom(later.events).map((e) => [String(e.task), e.why, String(e.holder?.task)])).toEqual([
      [String(WAITING), 'lock-held', String(SECOND)],
    ])
  })

  it('writes again when the reason is a different refusal', () => {
    const first = tick(lane(FIRST, [row(WAITING)]), NOW)
    // The lock is free, and the lane's one seat is taken by a row with no lock.
    const capped: RunState = {
      ...first.state,
      concurrency: 1,
      queue: [row(SECOND, null), row(WAITING)],
      started: [SECOND],
      running: [{ task: row(SECOND, null), pane: paneId('wG:p2'), since: NOW }],
      locks: [],
    }
    expect(noRoom(tick(capped, instant(NOW + TICK)).events).map((e) => [String(e.task), e.why])).toEqual([
      [String(WAITING), 'at-the-lane-cap'],
    ])
  })

  it('keeps the last written refusal in state for a reader', () => {
    const first = tick(lane(FIRST, [row(WAITING)]), NOW)
    const later = tick(first.state, instant(NOW + TICK))
    expect(later.state.noRoom?.map((r) => [String(r.task), r.why, r.at])).toEqual([
      [String(WAITING), 'lock-held', NOW],
    ])
  })

  it('writes a refusal again once the row was held and released between', () => {
    const first = tick(lane(FIRST, [row(WAITING)]), NOW)
    const origin = { kind: 'core', rule: ruleId('test') } as const
    const held = reduce(first.state, stamped({ at: NOW, origin, causedBy: null, kind: 'task.held', task: WAITING, cwd: '/x', file: '', why: 'test' }))
    const freed = reduce(held, stamped({ at: NOW, origin, causedBy: null, kind: 'task.unheld', task: WAITING }))
    expect(noRoom(tick(freed, instant(NOW + TICK)).events).map((e) => String(e.task))).toEqual([String(WAITING)])
  })
})
