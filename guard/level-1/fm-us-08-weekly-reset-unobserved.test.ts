import { describe, expect, it } from 'vitest'

import { instant, percent, zone } from '../../packages/deciding/src/primitives.js'
import type { Instant } from '../../packages/deciding/src/primitives.js'
import { classifyWeekFall, weekResetAt } from '../../packages/deciding/src/week.js'
import type { WeekPlan } from '../../packages/deciding/src/week.js'

const PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}
const NY = zone('America/New_York')
const at = (day: number, hour: number): Instant => instant(Date.UTC(2026, 8, day, hour + 4))
const figure = (value: number, time: Instant) => ({ percent: percent(value), readAt: time, resetAt: null })

describe('FM-US-08: the weekly window rolls at its configured reset', () => {
  it('distinguishes a real weekly reset from a misread fall within the same week', () => {
    const before = at(8, 3)
    const after = at(8, 6)

    expect(weekResetAt(before, PLAN, NY)).toBe(at(1, 5))
    expect(weekResetAt(after, PLAN, NY)).toBe(at(8, 5))
    expect(classifyWeekFall(figure(90, before), figure(2, after), PLAN, NY, 0)).toBe('reset')
  })

  it.todo('reads the new weekly figure and continues rows after the daemon crosses the reset; live usage seam')
})
