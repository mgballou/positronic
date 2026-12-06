import { describe, expect, it } from 'vitest'

import type { CalibrationSample, Spend } from '../src/calibrate.js'
import { calibrateFrom, isMeasured, measuredDollars } from '../src/calibrate.js'
import { costPerPoint, dollars, instant, percent } from '../src/primitives.js'

const SEED = costPerPoint(0.25)

const sample = (at: number, spentPct: number, spentUsd: number): CalibrationSample => ({
  at: instant(at),
  percentSpent: percent(spentPct),
  dollarsSpent: dollars(spentUsd),
})

describe('spend', () => {
  it('reports a measured figure', () => {
    const s: Spend = {
      kind: 'measured',
      dollars: dollars(11.16),
      from: 'transcript',
      at: instant(0),
    }
    expect(measuredDollars(s)).toBe(11.16)
  })

  it('reports nothing rather than zero when it could not measure', () => {
    const s: Spend = { kind: 'unmeasured', why: 'the pane dropped the cost field' }
    expect(measuredDollars(s)).toBeNull()
  })

  it('narrows a measured spend', () => {
    const s: Spend = { kind: 'measured', dollars: dollars(1), from: 'pane', at: instant(0) }
    expect(isMeasured(s)).toBe(true)
  })

  it('does not narrow an unmeasured one', () => {
    const s: Spend = { kind: 'unmeasured', why: 'no transcript' }
    expect(isMeasured(s)).toBe(false)
  })
})

describe('calibrating with nothing to learn from', () => {
  it('falls back to the seed with no samples', () => {
    expect(calibrateFrom([], SEED)).toEqual({
      dollarsPerPoint: SEED,
      basis: 'seeded from config',
      samples: 0,
    })
  })

  it('falls back to the seed on a single observation', () => {
    expect(calibrateFrom([sample(0, 10, 4)], SEED).samples).toBe(0)
  })

  it('carries the basis it was given for the seed', () => {
    expect(calibrateFrom([], SEED, 'seeded from 19-20 Aug').basis).toBe('seeded from 19-20 Aug')
  })
})

describe('calibrating from observations', () => {
  const run = [sample(0, 0, 0), sample(1_000, 10, 3.9), sample(2_000, 20, 7.8)]

  it('fits the measured rate', () => {
    expect(calibrateFrom(run, SEED).dollarsPerPoint).toBeCloseTo(0.39)
  })

  it('counts the pairs it used', () => {
    expect(calibrateFrom(run, SEED).samples).toBe(2)
  })

  it('says the rate was measured rather than seeded', () => {
    expect(calibrateFrom(run, SEED).basis).toBe('measured this run (n=2)')
  })
})

describe('a window reset in the middle of a run', () => {
  const across = [
    sample(0, 40, 15.6),
    sample(1_000, 80, 31.2),
    sample(2_000, 5, 33.15),
    sample(3_000, 45, 48.75),
  ]

  it('skips the pair that spans the reset', () => {
    expect(calibrateFrom(across, SEED).samples).toBe(2)
  })

  it('still fits the rate the two real pairs show', () => {
    expect(calibrateFrom(across, SEED).dollarsPerPoint).toBeCloseTo(0.39)
  })
})

describe('an observation where nothing moved', () => {
  it('ignores a pair with no window movement', () => {
    expect(calibrateFrom([sample(0, 20, 5), sample(1_000, 20, 9)], SEED).samples).toBe(0)
  })

  /**
   * The window is shared. Points move because somebody else is working, and a
   * pair that spent nothing measures nothing about this run's rate — it fits
   * dollars-per-point toward zero, and a rate of zero is a headroom of zero,
   * which refuses the whole night.
   */
  it('ignores a pair that spent nothing while the window moved', () => {
    expect(calibrateFrom([sample(0, 20, 5), sample(1_000, 30, 5)], SEED).samples).toBe(0)
  })

  it('falls back to the seed rather than fitting a rate of zero', () => {
    expect(calibrateFrom([sample(0, 20, 5), sample(1_000, 30, 5)], SEED).dollarsPerPoint).toBe(
      SEED,
    )
  })
})

/**
 * **A fit has to rest on enough of the window to be a measurement.**
 *
 * The window reads in whole points. The points a run of pairs counts add up to
 * the last reading less the first, so rounding puts the whole span out by up
 * to one point: all of it on a one-point span, a tenth of it on ten. The first
 * fit of 2026-09-06-midnight was one pair across one point — 5% at $1.12 and
 * 6% at $1.91 — and it priced the window at $0.79 a point, against a seed of
 * $1.17 and the $2.55 that night went on to measure.
 */
describe('a fit that rests on too little of the window', () => {
  const SEED_6_SEPTEMBER = costPerPoint(1.1655)
  const opening = [sample(0, 5, 1.115793), sample(37_680, 6, 1.9097395)]

  it('leaves the seed standing on one pair across one point', () => {
    expect(calibrateFrom(opening, SEED_6_SEPTEMBER).dollarsPerPoint).toBe(SEED_6_SEPTEMBER)
  })

  it('says it rests on nothing yet, rather than on one pair', () => {
    expect(calibrateFrom(opening, SEED_6_SEPTEMBER).samples).toBe(0)
  })

  it('says how far the window has moved toward a fit', () => {
    expect(calibrateFrom(opening, SEED_6_SEPTEMBER).basis).toBe(
      'seeded from config, with 1 of the 10 points a fit needs',
    )
  })

  it('leaves the seed standing at nine points', () => {
    const nine = [sample(0, 10, 4), sample(1_000, 19, 13)]
    expect(calibrateFrom(nine, SEED).dollarsPerPoint).toBe(SEED)
  })

  it('fits at ten', () => {
    const ten = [sample(0, 10, 4), sample(1_000, 20, 14)]
    expect(calibrateFrom(ten, SEED).dollarsPerPoint).toBeCloseTo(1, 10)
  })

  it('counts the points across every pair, not the points in one', () => {
    const run = [0, 3, 6, 9, 12].map((pct, i) => sample(i * 1_000, pct, pct * 0.39))
    const fit = calibrateFrom(run, SEED)

    expect(fit.dollarsPerPoint).toBeCloseTo(0.39, 10)
    expect(fit.samples).toBe(4)
  })

  /** Five points, a reset, then four: nine counted, and the fall is not a point. */
  it('does not count the points of a pair it skipped', () => {
    const across = [
      sample(0, 40, 15.6),
      sample(1_000, 45, 17.55),
      sample(2_000, 2, 18),
      sample(3_000, 6, 19.56),
    ]
    expect(calibrateFrom(across, SEED).dollarsPerPoint).toBe(SEED)
  })
})
