import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, measuredTotal, replay } from '../src/event.js'
import {
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.35),
  ceiling: percent(85),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const T = (n: number): Instant => instant(1_787_461_650_000 + n * 60_000)

let seq = 0
const sampled = (at: Instant, spentPct: number, spentUsd: number): Event => {
  seq += 1
  return {
    id: eventId(String(seq).padStart(12, '0')),
    at,
    kind: 'calibration.sampled',
    percentSpent: percent(spentPct),
    dollarsSpent: dollars(spentUsd),
  }
}

const after = (events: readonly Event[]) => replay(events, EMPTY_RUN_STATE(SEED))

describe('the rate a run spends against', () => {
  it('is the seed before anything has been measured', () => {
    expect(after([]).rate).toBe(0.35)
  })

  it('is still the seed on a single sample, which fits nothing', () => {
    expect(after([sampled(T(0), 10, 4)]).rate).toBe(0.35)
  })

  it('is the measured fit once two samples bracket a spend', () => {
    // 10 points and $12 later: $1.20 a point, not the $0.35 seed.
    expect(after([sampled(T(0), 10, 4), sampled(T(1), 20, 16)]).rate).toBeCloseTo(1.2, 10)
  })

  it('says the rate was measured rather than seeded', () => {
    const state = after([sampled(T(0), 10, 4), sampled(T(1), 20, 16)])
    expect(state.calibration.basis).toBe('measured this run (n=1)')
    expect(state.calibration.samples).toBe(1)
  })

  it('says the rate was seeded when nothing has been measured', () => {
    expect(after([]).calibration.basis).toBe('seeded from config')
  })

  it('ignores a pair spanning a window reset rather than fitting nonsense', () => {
    // The second reading is a fresh window: percent fell, so the pair measures nothing.
    expect(after([sampled(T(0), 80, 30), sampled(T(1), 5, 31)]).rate).toBe(0.35)
  })
})

/**
 * §5.8's rule, applied to a sum: a total that quietly leaves out a task nobody
 * costed is a zero wearing a measurement's clothes, and calibration would pair
 * it against a window figure the whole account moved.
 */
describe('what a run can say it has spent', () => {
  const started = (ids: readonly string[], costed: readonly [string, number][]) => ({
    ...EMPTY_RUN_STATE(SEED),
    started: ids.map((id) => taskId(id)),
    spend: costed.map(([id, amount]) => ({
      task: taskId(id),
      spend: {
        kind: 'measured' as const,
        dollars: dollars(amount),
        from: 'transcript' as const,
        at: T(0),
      },
    })),
  })

  it('is nothing at all before anything has started', () => {
    expect(measuredTotal(EMPTY_RUN_STATE(SEED))).toBeNull()
  })

  it('adds up the tasks it measured', () => {
    expect(
      measuredTotal(
        started(
          ['alpha', 'bravo'],
          [
            ['alpha', 3],
            ['bravo', 8.5],
          ],
        ),
      ),
    ).toBe(11.5)
  })

  it('refuses a total while a started task has never been costed', () => {
    expect(measuredTotal(started(['alpha', 'bravo'], [['alpha', 3]]))).toBeNull()
  })
})
