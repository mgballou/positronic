/**
 * Row 4's fifth thing — *"there needs to be some feedback or a flag around
 * exceeding +14/15% on a given 'day'."*
 *
 * That is a **signal, not a gate**: the cumulative cap does the stopping, and
 * this says which day ran hot even on a week whose total was still fine.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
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

/** Thursday 3 September 2026, 07:00 New York — day 3, which opened at 05:00. */
const NOW: Instant = instant(Date.UTC(2026, 8, 3, 11, 0))
const BEFORE_IT_OPENED: Instant = instant(Date.UTC(2026, 8, 3, 8, 30))

const SEED: RunSeed = {
  zone: ZONE,
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(Date.UTC(2026, 8, 3, 20, 0)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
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

const read = (percentSpent: number, readAt: Instant) => ({
  percent: percent(percentSpent),
  from: PANE,
  readAt,
  resetAt: null,
})

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  queue: [task],
  readings: [READING],
  ...over,
})

const overIn = (state: RunState) =>
  decide(state, NOW).events.flatMap((e) => (e.kind === 'week.day_over' ? [e] : []))

describe('a day that ran hot', () => {
  /** It opened at 25% and stands at 41% — sixteen points, past a seventh. */
  const hot = run({
    week: read(41, NOW),
    weekReads: [read(25, BEFORE_IT_OPENED), read(41, NOW)],
  })

  it('is flagged', () => {
    expect(overIn(hot)).toHaveLength(1)
  })

  it('says which day it was', () => {
    expect(overIn(hot)[0]?.day).toBe(3)
  })

  it('says what the day spent', () => {
    expect(overIn(hot)[0]?.spentPct).toBeCloseTo(16, 6)
  })

  /** The cumulative cap at day 3 is 33.86 and the week stands at 41. */
  it('does not stop the run on its own account — the cumulative cap does that', () => {
    const under = run({
      week: read(20, NOW),
      weekReads: [read(4, BEFORE_IT_OPENED), read(20, NOW)],
    })
    expect(decide(under, NOW).commands.some((c) => c.kind === 'start-task')).toBe(true)
    expect(overIn(under)).toHaveLength(1)
  })

  it('is said once, not on every tick of the day', () => {
    expect(overIn({ ...hot, daysOver: [3] })).toHaveLength(0)
  })
})

describe('a day that stayed inside its share', () => {
  it('is not flagged', () => {
    const calm = run({
      week: read(33, NOW),
      weekReads: [read(25, BEFORE_IT_OPENED), read(33, NOW)],
    })
    expect(overIn(calm)).toHaveLength(0)
  })
})

describe('a day this run did not see open', () => {
  /**
   * The midnight lane starts at 00:05, four hours and fifty-five minutes into a
   * day that opened at 05:00 the previous morning. It has no reading from that
   * boundary and cannot say what the day has spent — which is not the same as
   * saying the day spent nothing.
   */
  it('is not flagged, however high the week stands', () => {
    const blind = run({ week: read(60, NOW), weekReads: [read(60, NOW)] })
    expect(overIn(blind)).toHaveLength(0)
  })

  it('is not flagged when no weekly figure was read at all', () => {
    expect(overIn(run({ week: null, weekReads: [] }))).toHaveLength(0)
  })
})
