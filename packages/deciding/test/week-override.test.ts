/**
 * Row 5 — the override, and why it has to reach a run that is already going.
 *
 * *"If override is on, then things can continue to run forward as much as time
 * allows."*
 *
 * `seedFrom` freezes the lane's settings into the run seed at claim time, so a
 * lane setting edited mid-run is inert — on 30 August he edited `refill` while
 * a run was live and nothing read it. **An override he can only set before
 * midnight is an override that cannot answer the night it is needed.**
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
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
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WeekPlan } from '../src/week.js'
import type { WindowReading } from '../src/window.js'

const ZONE = zone('America/New_York')

const WEEK: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/**
 * Wednesday 2 September 2026, 06:00 New York — day 2, outside his day, so the
 * cap is two whole shares: 28.57%.
 */
const NOW: Instant = instant(Date.UTC(2026, 8, 2, 10, 0))

const SEED: RunSeed = {
  zone: ZONE,
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(Date.UTC(2026, 8, 2, 20, 0)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  week: WEEK,
}

const PANE = paneId('wG:p1')

const READING: WindowReading = {
  kind: 'reading',
  percent: percent(20),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
}

const task: Task = {
  id: taskId('alpha'),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
}

/** Well past day 2's cap of 28.57%. */
const SPENT = { percent: percent(40), from: PANE, readAt: NOW, resetAt: null }

const run = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  queue: [task],
  readings: [READING],
  week: SPENT,
  ...over,
})

const startsIn = (state: RunState): readonly string[] =>
  decide(state, NOW)
    .commands.filter((c) => c.kind === 'start-task')
    .map((c) => String(c.task))

describe('a run over the cap with no override', () => {
  it('starts nothing', () => {
    expect(startsIn(run())).toEqual([])
  })

  it('stops asking for more work', () => {
    expect(
      decide(run({ phase: 'armed', queue: [] }), NOW).commands.some((c) => c.kind === 'wake'),
    ).toBe(false)
  })
})

describe('a run over the cap with the override on', () => {
  const overridden = run({ weekOverride: true })

  it('carries on starting work', () => {
    expect(startsIn(overridden)).toEqual(['alpha'])
  })

  it('carries on asking for more work', () => {
    expect(
      decide(run({ weekOverride: true, phase: 'armed', queue: [] }), NOW).commands.some(
        (c) => c.kind === 'wake',
      ),
    ).toBe(true)
  })

  /** The five-hour ceiling is a different limit and the override does not touch it. */
  it('is still held by the five-hour window when that one is full', () => {
    const full: WindowReading = { ...READING, percent: percent(96) }
    expect(startsIn(run({ weekOverride: true, readings: [full] }))).toEqual([])
  })

  /** And the deadline still governs what may start. */
  it('is still governed by the lane deadline', () => {
    const late = instant(Date.UTC(2026, 8, 2, 19, 45))
    expect(
      decide(run({ weekOverride: true }), late).commands.filter((c) => c.kind === 'start-task'),
    ).toEqual([])
  })
})

/**
 * The weekly cap is two caps now — the night's, bounded by the window, and a
 * tighter one for a lane running ahead of it. The override lifts whichever
 * applies to this run; it is not a switch between them.
 */
describe('the override on the lane that runs ahead of the night', () => {
  const asDayLane = (weekOverride: boolean): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day', weekOverride }),
        phase: 'dispatching',
        queue: [task],
        readings: [READING],
        startedAt: NOW,
        /**
         * It started with the week at 3, so its budget runs out at 5.6 — and
         * the week stands at 6.
         */
        weekAtStart: { percent: percent(3), from: PANE, readAt: NOW, resetAt: null },
        week: { percent: percent(6), from: PANE, readAt: NOW, resetAt: null },
      },
      NOW,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('is held by its own share without one', () => {
    expect(asDayLane(false)).toEqual([])
  })

  it('carries on with one, lifting whichever cap this run had', () => {
    expect(asDayLane(true)).toEqual(['alpha'])
  })
})

describe('the override the lane was armed with', () => {
  it('is off unless the lane says otherwise', () => {
    expect(EMPTY_RUN_STATE(SEED).weekOverride).toBe(false)
  })

  it('is on from the seed when the lane was armed with it', () => {
    expect(EMPTY_RUN_STATE({ ...SEED, weekOverride: true }).weekOverride).toBe(true)
  })
})

describe('the override a file turned on mid-run', () => {
  let seq = 0
  const setting = (on: boolean): Event => {
    seq += 1
    return {
      id: eventId(String(seq).padStart(12, '0')),
      at: NOW,
      kind: 'week.override_set',
      on,
      origin: { kind: 'human', via: 'cli' },
      causedBy: null,
    }
  }

  it('turns it on for a run that was armed without one', () => {
    expect(replay([setting(true)], EMPTY_RUN_STATE(SEED)).weekOverride).toBe(true)
  })

  it('turns it off again', () => {
    expect(replay([setting(true), setting(false)], EMPTY_RUN_STATE(SEED)).weekOverride).toBe(
      false,
    )
  })

  it('turns it off for a run the lane armed with one', () => {
    expect(
      replay([setting(false)], EMPTY_RUN_STATE({ ...SEED, weekOverride: true })).weekOverride,
    ).toBe(false)
  })

  it('lets the run carry on where it had stopped', () => {
    const state = replay([setting(true)], run())
    expect(startsIn(state)).toEqual(['alpha'])
  })
})
