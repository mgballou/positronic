import { describe, expect, it } from 'vitest'

import {
  POOL_READING_MAX_AGE,
  overPoolBudget,
  poolHeadroom,
  poolHeadroomLine,
  readingForPool,
} from '../src/pool-budget.js'
import type { PoolBudgetReading } from '../src/pool-budget.js'
import { dateIn, isCurrent, resolveFace } from '../src/window.js'
import type { WindowReading } from '../src/window.js'
import { clockFace, instant, paneId, percent, spentShare, zone } from '../src/primitives.js'

const NOW = instant(Date.UTC(2026, 9, 12, 23, 0))
const EASTERN = zone('America/New_York')
const WINDOW_BUDGET = { shape: 'window' as const, ceilingPct: 85 }

const windowReading = (share: number, readAt = NOW): PoolBudgetReading => ({
  shape: 'window',
  percent: spentShare(share),
  readAt,
})

const paneReading = (face: string, share: number): WindowReading => ({
  kind: 'reading',
  percent: percent(share),
  resetFace: clockFace(face),
  readAt: NOW,
  source: paneId('pool-window-depth'),
  paneState: 'working',
})

describe('pool budget depth', () => {
  it('has room under its line and holds at or over it', () => {
    expect(overPoolBudget(WINDOW_BUDGET, windowReading(84))).toBe(false)
    expect(overPoolBudget(WINDOW_BUDGET, windowReading(85))).toBe(true)
    expect(overPoolBudget(WINDOW_BUDGET, windowReading(92))).toBe(true)

    expect(poolHeadroom(WINDOW_BUDGET, windowReading(84))).toEqual({
      kind: 'room',
      percent: 84,
      ceilingPct: 85,
    })
    expect(poolHeadroomLine('codex', poolHeadroom(WINDOW_BUDGET, windowReading(85)))).toBe(
      'codex: 85% past the 85% ceiling',
    )
  })

  it('treats missing and stale readings as unknown, then falls back to a fresh parent', () => {
    const pools = {
      root: { concurrency: 2 },
      child: { concurrency: 2, parent: 'root' },
    }
    expect(readingForPool('child', {}, pools, NOW)).toBeNull()

    const staleAt = instant(NOW - POOL_READING_MAX_AGE - 1)
    const stale: PoolBudgetReading = windowReading(98, staleAt)
    expect(readingForPool('child', { child: stale }, pools, NOW)).toBeNull()

    const parent = windowReading(70)
    expect(readingForPool('child', { child: stale, root: parent }, pools, NOW)).toBe(parent)
    expect(poolHeadroom(WINDOW_BUDGET, null)).toEqual({ kind: 'unknown', why: 'no reading' })
  })

  it('stops at the first usable reading in a nested parent chain', () => {
    const pools = {
      root: { concurrency: 2 },
      middle: { concurrency: 2, parent: 'root' },
      leaf: { concurrency: 1, parent: 'middle' },
    }
    const leaf = windowReading(30)
    const root = windowReading(90)
    expect(readingForPool('leaf', { leaf, root }, pools, NOW)).toBe(leaf)
    expect(readingForPool('leaf', { root }, pools, NOW)).toBe(root)
  })

  it('uses a readable middle parent before the root for pool admission', () => {
    const pools = {
      root: { concurrency: 2 },
      middle: { concurrency: 2, parent: 'root' },
      leaf: { concurrency: 1, parent: 'middle' },
    }
    const middle = windowReading(84)
    const root = windowReading(90)

    const reading = readingForPool('leaf', { middle, root }, pools, NOW)
    expect(reading).toBe(middle)
    expect(poolHeadroom(WINDOW_BUDGET, reading)).toEqual({
      kind: 'room',
      percent: 84,
      ceilingPct: 85,
    })
  })
})

describe('a five-hour window across midnight', () => {
  it('keeps an opening reading current until its reset at midnight', () => {
    const opens = paneReading('12:00am', 0)
    expect(dateIn(NOW, EASTERN)).toBe('2026-10-12')
    expect(resolveFace(clockFace('12:00am'), NOW, EASTERN)).toBe(Date.UTC(2026, 9, 13, 4))
    expect(isCurrent(opens, NOW, EASTERN)).toBe(true)
  })

  it('accepts a filled reading at the reset and rejects it just after the reset passed', () => {
    const filled = paneReading('12:00am', 100)
    const reset = instant(Date.UTC(2026, 9, 13, 4))
    expect(isCurrent(filled, reset, EASTERN)).toBe(true)
    expect(dateIn(reset, EASTERN)).toBe('2026-10-13')
    expect(isCurrent(filled, instant(reset + 1), EASTERN)).toBe(false)
  })
})
