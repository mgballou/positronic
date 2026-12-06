import { describe, expect, it } from 'vitest'

import { codexWeekOf } from '../../src/pool-budget.js'
import { instant, percent, spentShare } from '../../src/primitives.js'
import { readerPoolPercent } from '../../src/pool-reader.js'
import type { PoolWindowRead, ReaderShareTerms } from '../../src/pool-reader.js'
import { DEFAULT_WEEK_PLAN } from '../../src/week.js'

const NOW = instant(Date.UTC(2026, 8, 25, 5, 44))
const DAY = 24 * 60 * 60 * 1000
const TERMS: ReaderShareTerms = {
  anchor: NOW,
  plan: DEFAULT_WEEK_PLAN,
  ceiling: percent(95),
  override: false,
}

describe('FM-US-08 weekly readings and reset handling', () => {
  it('reads the weekly window and its reset instead of reporting no week', () => {
    expect(
      codexWeekOf({
        windows: [
          { window_minutes: 300, used_percent: 47, resets_at: 1_790_845_526 },
          { window_minutes: 10_080, used_percent: 20, resets_at: 1_791_067_236 },
        ],
      }),
    ).toEqual({ week: 20, weekResetsAt: 1_791_067_236_000 })
  })

  it('applies the weekly cap while live and drops the spent figure after reset', () => {
    const live: PoolWindowRead = {
      fiveHour: null,
      week: spentShare(100),
      weekResetsAt: instant(NOW + 6 * DAY),
    }
    const rolled: PoolWindowRead = { ...live, weekResetsAt: instant(NOW - 1) }

    expect(readerPoolPercent(live, NOW, TERMS, 95)).toBe(100)
    expect(readerPoolPercent(rolled, NOW, TERMS, 95)).toBeNull()
  })
})
