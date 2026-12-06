/**
 * The `claude` pool's meter is the higher of the five-hour figure and the week
 * against its cap, restated so the week reads the ceiling exactly at the cap.
 */

import { describe, expect, it } from 'vitest'

import { claudePoolPercent } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import { costPerPoint, instant, mins, paneId, percent, zone } from '../src/primitives.js'
import type { WeekPlan } from '../src/week.js'

const WEEK: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/** Wednesday 2 September 2026, 06:00 New York — day 2; the night cap is 28.57%. */
const NOW: Instant = instant(Date.UTC(2026, 8, 2, 10, 0))

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(Date.UTC(2026, 8, 2, 20, 0)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  week: WEEK,
}

const withWeek = (spent: number | null, over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  startedAt: instant(NOW - mins(30)),
  week:
    spent === null
      ? null
      : { percent: percent(spent), from: paneId('p'), readAt: NOW, resetAt: null },
  ...over,
})

describe('claudePoolPercent', () => {
  it('is the five-hour figure when no week has been read', () => {
    expect(claudePoolPercent(percent(40), withWeek(null), NOW, 95)).toBe(40)
  })

  it('is the week figure when it is the higher', () => {
    const week = claudePoolPercent(percent(10), withWeek(20), NOW, 95)
    expect(week).not.toBeNull()
    expect(week).toBeGreaterThan(10)
    expect(week).toBeLessThan(95)
  })

  it('reaches the ceiling at the cap, and passes it over the cap', () => {
    expect(claudePoolPercent(percent(10), withWeek(29), NOW, 95)).toBeGreaterThanOrEqual(95)
    expect(claudePoolPercent(percent(10), withWeek(28), NOW, 95)).toBeLessThan(95)
  })

  it('is clamped at 100 for a week far past its cap', () => {
    expect(claudePoolPercent(percent(10), withWeek(100), NOW, 95)).toBe(100)
  })

  it('leaves the week out while the override is on', () => {
    expect(claudePoolPercent(percent(10), withWeek(100, { weekOverride: true }), NOW, 95)).toBe(
      10,
    )
  })

  it('is the week alone when the five-hour figure is unread', () => {
    expect(claudePoolPercent(null, withWeek(100), NOW, 95)).toBe(100)
    expect(claudePoolPercent(null, withWeek(null), NOW, 95)).toBeNull()
  })
})
