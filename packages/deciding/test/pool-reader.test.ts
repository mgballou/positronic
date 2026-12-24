/**
 * A reader command's print, read strictly, and the figure a reader-fed pool's
 * ceiling is compared against: the highest of the five-hour window, the week,
 * and the week against the night's cumulative day share.
 */

import { describe, expect, it } from 'vitest'

import { PoolBudgetConfig } from '../src/config.js'
import type { PoolWindowRead, ReaderShareTerms } from '../src/pool-reader.js'
import {
  paceGapOf,
  poolWindowOf,
  readerDayIndex,
  readerPoolPercent,
  readerPoolReading,
} from '../src/pool-reader.js'
import type { Instant } from '../src/primitives.js'
import { instant, percent, spentShare } from '../src/primitives.js'
import { DEFAULT_WEEK_PLAN } from '../src/week.js'

const DAY = 24 * 60 * 60 * 1000

/** Friday 25 September 2026, 01:44 New York. */
const NOW: Instant = instant(Date.UTC(2026, 8, 25, 5, 44))

const TERMS: ReaderShareTerms = {
  anchor: NOW,
  plan: DEFAULT_WEEK_PLAN,
  ceiling: percent(95),
  override: false,
}

/** A week that opened `day - 1` days and one hour before `NOW`. */
const onDay = (
  day: number,
  weekPct: number,
  fiveHourPct: number | null = 0,
): PoolWindowRead => ({
  fiveHour: fiveHourPct === null ? null : spentShare(fiveHourPct),
  week: spentShare(weekPct),
  weekResetsAt: instant(NOW + (8 - day) * DAY - 60 * 60 * 1000),
})

describe('poolWindowOf', () => {
  it('reads the three fields, a reset as epoch ms or ISO', () => {
    expect(poolWindowOf({ fiveHourPct: 12, weekPct: 37, resetsAt: 1790480144968 })).toEqual({
      fiveHour: 12,
      week: 37,
      weekResetsAt: 1790480144968,
    })
    expect(
      poolWindowOf({ fiveHourPct: 0, weekPct: 37, resetsAt: '2026-09-26T23:35:44Z' })
        ?.weekResetsAt,
    ).toBe(Date.UTC(2026, 8, 26, 23, 35, 44))
  })

  it('takes a null reset as a window with no spend, not a failure', () => {
    expect(poolWindowOf({ fiveHourPct: 0, weekPct: 0, resetsAt: null })).toEqual({
      fiveHour: 0,
      week: 0,
      weekResetsAt: null,
    })
  })

  it('carries the print’s own readAt, as milliseconds or ISO 8601', () => {
    const at = Date.parse('2026-09-26T23:35:44Z')
    expect(poolWindowOf({ fiveHourPct: 1, readAt: at })?.readAt).toBe(at)
    expect(poolWindowOf({ fiveHourPct: 1, readAt: at + 0.75 })?.readAt).toBe(at)
    expect(poolWindowOf({ fiveHourPct: 1, readAt: '2026-09-26T23:35:44Z' })?.readAt).toBe(at)
  })

  it('keeps the figures and drops a readAt it cannot use', () => {
    for (const readAt of [null, 'Saturday', Number.NaN, 1790480144, {}]) {
      const read = poolWindowOf({ fiveHourPct: 1, readAt })
      expect(read?.fiveHour).toBe(1)
      expect(read).not.toHaveProperty('readAt')
    }
  })

  it('reads a figure past 100 as printed, a window spent past its whole', () => {
    expect(poolWindowOf({ fiveHourPct: 140, weekPct: 100 })?.fiveHour).toBe(140)
  })

  it('refuses a print that measured nothing, rather than reading it as empty', () => {
    expect(poolWindowOf(null)).toBeNull()
    expect(poolWindowOf([])).toBeNull()
    expect(poolWindowOf('37')).toBeNull()
    expect(poolWindowOf({})).toBeNull()
    expect(poolWindowOf({ fiveHourPct: '12', weekPct: 37 })).toBeNull()
    expect(poolWindowOf({ fiveHourPct: 12, weekPct: Number.NaN })).toBeNull()
    expect(poolWindowOf({ fiveHourPct: 12, weekPct: 37, resetsAt: 'Saturday' })).toBeNull()
  })
})

describe('readerDayIndex', () => {
  it('counts from seven days before the stated reset', () => {
    const resets = instant(NOW + 7 * DAY - 1)
    expect(readerDayIndex(NOW, resets)).toBe(1)
    expect(readerDayIndex(instant(NOW + DAY), resets)).toBe(2)
    expect(readerDayIndex(instant(NOW + 6 * DAY), resets)).toBe(7)
  })

  it('is day 1 for a window with no reset, and for a run begun before the window opened', () => {
    expect(readerDayIndex(NOW, null)).toBe(1)
    expect(readerDayIndex(instant(NOW - 3 * DAY), instant(NOW + 7 * DAY))).toBe(1)
  })
})

describe('readerPoolPercent', () => {
  it('is over the ceiling for a spent week on any day', () => {
    for (const day of [1, 4, 7]) {
      expect(readerPoolPercent(onDay(day, 100), NOW, TERMS, 95)).toBe(100)
    }
  })

  it('reaches the ceiling at the day share: about 14.3% a day, cumulative', () => {
    expect(readerPoolPercent(onDay(1, 14.3), NOW, TERMS, 95)).toBeGreaterThanOrEqual(95)
    expect(readerPoolPercent(onDay(1, 14), NOW, TERMS, 95)).toBeLessThan(95)
    expect(readerPoolPercent(onDay(3, 42.9), NOW, TERMS, 95)).toBeGreaterThanOrEqual(95)
    expect(readerPoolPercent(onDay(3, 42), NOW, TERMS, 95)).toBeLessThan(95)
  })

  it('holds the ceiling back on the week itself, even on the last day', () => {
    expect(readerPoolPercent(onDay(7, 95), NOW, TERMS, 95)).toBeGreaterThanOrEqual(95)
    expect(readerPoolPercent(onDay(7, 90), NOW, TERMS, 95)).toBeLessThan(95)
  })

  it('is the five-hour figure when that is the tighter', () => {
    expect(readerPoolPercent(onDay(5, 10, 97), NOW, TERMS, 95)).toBe(97)
  })

  it('lets the override lift the day share and nothing else', () => {
    const lifted = { ...TERMS, override: true }
    expect(readerPoolPercent(onDay(1, 40), NOW, lifted, 95)).toBe(40)
    expect(readerPoolPercent(onDay(1, 100), NOW, lifted, 95)).toBe(100)
    expect(readerPoolPercent(onDay(1, 10, 96), NOW, lifted, 95)).toBe(96)
  })

  it('anchors the day on the run start, not the clock', () => {
    const read = onDay(3, 35)
    const started = { ...TERMS, anchor: instant(NOW - 2 * DAY) }
    expect(readerPoolPercent(read, NOW, TERMS, 95)).toBeLessThan(95)
    expect(readerPoolPercent(read, NOW, started, 95)).toBeGreaterThanOrEqual(95)
  })

  it('drops a week whose stated reset has passed, and is null with nothing left', () => {
    const rolled: PoolWindowRead = {
      fiveHour: null,
      week: spentShare(100),
      weekResetsAt: instant(NOW - 1),
    }
    expect(readerPoolPercent(rolled, NOW, TERMS, 95)).toBeNull()
    expect(readerPoolPercent({ ...rolled, fiveHour: spentShare(20) }, NOW, TERMS, 95)).toBe(20)
  })
})

describe('a reader pool paced none', () => {
  const free: ReaderShareTerms = { ...TERMS, pace: 'none' }

  it('is never held by the day share: 40% on day 1 reads as 40', () => {
    expect(readerPoolPercent(onDay(1, 40), NOW, TERMS, 95)).toBeGreaterThanOrEqual(95)
    expect(readerPoolPercent(onDay(1, 40), NOW, free, 95)).toBe(40)
    expect(readerPoolPercent(onDay(1, 90), NOW, free, 95)).toBe(90)
  })

  it('is held at its weekly ceiling on any day', () => {
    for (const day of [1, 4, 7]) {
      expect(readerPoolPercent(onDay(day, 95), NOW, free, 95)).toBeGreaterThanOrEqual(95)
    }
  })

  it('is held at its five-hour window', () => {
    expect(readerPoolPercent(onDay(1, 10, 97), NOW, free, 95)).toBe(97)
  })

  it('carries no pace gap, since it has no pace to stand from', () => {
    expect(readerPoolReading(onDay(2, 10), NOW, free, 95).paceGap).toBeNull()
    expect(
      readerPoolReading(onDay(2, 10), NOW, { ...TERMS, pace: 'day-share' }, 95).paceGap,
    ).not.toBeNull()
  })
})

describe('the reader in config', () => {
  it('is an argv on a window budget, and a seat still loads', () => {
    const reader = { command: ['python3', 'scripts/gateway_credits.py', '--budget'] }
    expect(PoolBudgetConfig.parse({ shape: 'window', ceilingPct: 95, reader })).toEqual({
      shape: 'window',
      ceilingPct: 95,
      reader,
    })
    expect(PoolBudgetConfig.parse({ shape: 'seat' })).toEqual({ shape: 'seat' })
  })

  it('takes a pace of day-share or none on a window, and leaves an absent one absent', () => {
    for (const pace of ['day-share', 'none'] as const) {
      expect(PoolBudgetConfig.parse({ shape: 'window', ceilingPct: 95, pace })).toEqual({
        shape: 'window',
        ceilingPct: 95,
        pace,
      })
    }
    expect(PoolBudgetConfig.parse({ shape: 'window', ceilingPct: 95 })).not.toHaveProperty(
      'pace',
    )
  })

  it('refuses a pace it does not know, and a pace on a seat', () => {
    expect(() =>
      PoolBudgetConfig.parse({ shape: 'window', ceilingPct: 95, pace: 'weekly' }),
    ).toThrow()
    expect(() => PoolBudgetConfig.parse({ shape: 'seat', pace: 'none' })).toThrow()
  })

  it('refuses an empty command, a shell string, and a reader on a seat', () => {
    expect(() =>
      PoolBudgetConfig.parse({ shape: 'window', ceilingPct: 95, reader: { command: [] } }),
    ).toThrow()
    expect(() =>
      PoolBudgetConfig.parse({ shape: 'window', ceilingPct: 95, reader: { command: 'x --y' } }),
    ).toThrow()
    expect(() =>
      PoolBudgetConfig.parse({ shape: 'seat', reader: { command: ['x'] } }),
    ).toThrow()
  })
})

describe('paceGapOf', () => {
  it('is the shortfall, positive, for a week behind its share', () => {
    // Day 2 of 7: the cap is 2 x 14.2857 = 28.57, and 10% is spent.
    const read = onDay(2, 10)
    expect(paceGapOf(spentShare(10), read.weekResetsAt, TERMS)).toBeCloseTo(18.5714, 3)
  })

  it('is negative, how far ahead, for a week past its share', () => {
    const read = onDay(2, 40)
    expect(paceGapOf(spentShare(40), read.weekResetsAt, TERMS)).toBeCloseTo(-11.4286, 3)
  })

  it('is on the reading of a reader pool, and the override leaves it alone', () => {
    const read = onDay(2, 10)
    expect(readerPoolReading(read, NOW, TERMS, 95).paceGap).toBeCloseTo(18.5714, 3)
    expect(readerPoolReading(read, NOW, { ...TERMS, override: true }, 95).paceGap).toBeCloseTo(
      18.5714,
      3,
    )
  })

  it('is null for a week with nothing to count against', () => {
    expect(
      readerPoolReading({ ...onDay(2, 10), week: null }, NOW, TERMS, 95).paceGap,
    ).toBeNull()
  })
})
