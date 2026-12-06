/**
 * Adversarial — arithmetic invariants of the window, pool and calibration
 * figures, as properties.
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { calibrateFrom } from '../../src/calibrate.js'
import type { CalibrationSample } from '../../src/calibrate.js'
import { headroom } from '../../src/headroom.js'
import { codexWindowPercent, overPoolBudget, poolHeadroom } from '../../src/pool-budget.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  paneId,
  percent,
  spentShare,
  zone,
} from '../../src/primitives.js'
import type { WindowReading } from '../../src/window.js'

const NOW = instant(Date.UTC(2026, 8, 2, 6, 0))
const UTC = zone('UTC')

const reading = (p: number): WindowReading => ({
  kind: 'reading',
  percent: percent(p),
  resetFace: clockFace('9:00am'),
  weekPercent: null,
  readAt: NOW,
  source: paneId('wG:p1'),
  paneState: 'working',
})

const pct = fc.double({ min: 0, max: 100, noNaN: true })

/** A pot's spent share, which an overspent account carries past 100. */
const spent = fc.double({ min: 0, max: 300, noNaN: true })

describe('headroom', () => {
  it('is never negative, never NaN, and never grows as the window is spent', () => {
    fc.assert(
      fc.property(pct, pct, pct, fc.double({ min: 0, max: 50, noNaN: true }), (a, b, c, r) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a]
        const ceiling = percent(c)
        const rate = costPerPoint(r)
        const at = (p: number) => headroom([reading(p)], rate, NOW, UTC, ceiling)
        const room = (p: number): number => {
          const h = at(p)
          return h.kind === 'room' ? h.dollars : 0
        }
        expect(Number.isFinite(room(lo))).toBe(true)
        expect(room(lo)).toBeGreaterThanOrEqual(0)
        expect(room(hi)).toBeLessThanOrEqual(room(lo) + 1e-9)
        expect(at(c).kind).toBe('full')
      }),
    )
  })
})

describe('a pool ceiling', () => {
  it('is over at or past the ceiling and has room below it, and doctor agrees', () => {
    fc.assert(
      fc.property(pct, pct, (p, c) => {
        const budget = { shape: 'window', ceilingPct: c } as const
        const r = { shape: 'window', percent: spentShare(p) } as const
        const over = overPoolBudget(budget, r)
        expect(over).toBe(p >= c)
        expect(poolHeadroom(budget, r).kind).toBe(over ? 'over' : 'room')
      }),
    )
  })

  it('reads a pot past its whole as overdrawn by exactly the points past 100', () => {
    fc.assert(
      fc.property(spent, pct, (p, c) => {
        const budget = { shape: 'window', ceilingPct: c } as const
        const r = { shape: 'window', percent: spentShare(p) } as const
        const h = poolHeadroom(budget, r)
        expect(overPoolBudget(budget, r)).toBe(p >= c || p > 100)
        expect(h.kind).toBe(p > 100 ? 'overdrawn' : p >= c ? 'over' : 'room')
        if (h.kind === 'overdrawn') {
          expect(h.by).toBe(p - 100)
          expect(h.by).toBeGreaterThan(0)
          expect(h.percent).toBe(p)
        }
        if (h.kind === 'room') expect(h.ceilingPct - h.percent).toBeGreaterThan(0)
      }),
    )
  })

  it('takes the highest live Codex window whatever their order', () => {
    fc.assert(
      fc.property(fc.array(spent, { minLength: 1, maxLength: 4 }), (ps) => {
        const read = codexWindowPercent({
          windows: ps.map((used_percent) => ({ used_percent })),
        })
        expect(read?.percent).toBe(Math.max(...ps))
      }),
    )
  })
})

describe('calibration', () => {
  const sample = fc.record({
    at: fc.constant(NOW),
    percentSpent: pct.map(percent),
    dollarsSpent: fc.double({ min: 0, max: 500, noNaN: true }).map(dollars),
  })

  it('is always a finite, non-negative rate and never throws', () => {
    fc.assert(
      fc.property(fc.array(sample, { maxLength: 40 }), (samples) => {
        const fit = calibrateFrom(samples, costPerPoint(0.39))
        expect(Number.isFinite(fit.dollarsPerPoint)).toBe(true)
        expect(fit.dollarsPerPoint).toBeGreaterThanOrEqual(0)
      }),
    )
  })

  /**
   * A pair of samples either side of a five-hour roll: 60% at $20, the window
   * rolls, 12% at $50. `dPoints` is negative and the pair is dropped, which is
   * right. But a pair that lands *above* its predecessor after a roll — 10% at
   * $20, roll, 21% at $80 — reads as 11 points for $60, where the real spend
   * was 90 + 21 points. `sample` writes a pair only when both figures moved,
   * so one pair can span the roll. Each sample carries the reset its window
   * named, and that is what gives the roll away.
   */
  const HOUR = 3_600_000
  const before: CalibrationSample = {
    at: instant(NOW - HOUR * 2),
    percentSpent: percent(10),
    dollarsSpent: dollars(20),
    resetAt: instant(NOW - HOUR),
  }
  const after: CalibrationSample = {
    at: NOW,
    percentSpent: percent(21),
    dollarsSpent: dollars(80),
    resetAt: instant(NOW + HOUR * 4),
  }

  it('does not learn a rate from a pair that spans a window roll', () => {
    const fit = calibrateFrom([before, after], costPerPoint(0.39))
    /** $60 over 11 points is $5.45 a point — fourteen times the seed. */
    expect(fit.dollarsPerPoint).toBeLessThan(1)
  })

  it('drops the pair once the earlier reset has passed, whatever the later one names', () => {
    const { resetAt: _gone, ...unnamed } = after
    expect(calibrateFrom([before, unnamed], costPerPoint(0.39)).samples).toBe(0)
  })

  it('drops a pair of older samples, with no reset, taken a whole window apart', () => {
    const old = {
      at: instant(NOW - HOUR * 5),
      percentSpent: percent(10),
      dollarsSpent: dollars(20),
    }
    const late = { at: NOW, percentSpent: percent(21), dollarsSpent: dollars(80) }
    expect(calibrateFrom([old, late], costPerPoint(0.39)).samples).toBe(0)
  })

  it('control: the same pair inside one window is learned', () => {
    const inside = { ...before, resetAt: after.resetAt ?? null }
    const fit = calibrateFrom([inside, after], costPerPoint(0.39))
    expect(fit.samples).toBe(1)
    expect(Number(fit.dollarsPerPoint)).toBeCloseTo(60 / 11)
  })
})
