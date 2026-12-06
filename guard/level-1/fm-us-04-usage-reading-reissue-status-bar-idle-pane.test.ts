import { describe, expect, it } from 'vitest'

import { clockFace, instant, paneId, percent, zone } from '../../packages/deciding/src/primitives.js'
import type { Instant } from '../../packages/deciding/src/primitives.js'
import { classifyWeekFall } from '../../packages/deciding/src/week.js'
import type { WeekPlan } from '../../packages/deciding/src/week.js'
import type { WindowReading } from '../../packages/deciding/src/window.js'
import { isCurrent, weekReading } from '../../packages/deciding/src/window.js'

const NOW = instant(Date.UTC(2026, 8, 4, 20, 0))
const NY = zone('America/New_York')
const RESET = instant(Date.UTC(2026, 8, 8, 9, 0))
const PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

const reading = (
  source: string,
  weekly: number,
  instrument: 'payload' | 'scrape',
  paneState: 'working' | 'idle',
): WindowReading => ({
  kind: 'reading',
  percent: percent(41),
  resetFace: clockFace('2:00pm'),
  weekPercent: percent(weekly),
  weekResetAt: RESET,
  instrument,
  readAt: NOW,
  source: paneId(source),
  paneState,
})

const figure = (value: number, at: Instant) => ({ percent: percent(value), readAt: at, resetAt: RESET })

describe('FM-US-04: usage readings do not turn an idle pane into live spend', () => {
  it('takes the highest live payload and drops a much higher idle pane figure', () => {
    const readings = [
      reading('live-a:p1', 1, 'payload', 'working'),
      reading('live-b:p1', 6, 'payload', 'working'),
      reading('idle:p1', 48, 'scrape', 'idle'),
    ]

    expect(weekReading(readings)?.percent).toBe(6)
    expect(weekReading(readings)?.from).toBe('live-b:p1')
  })

  it('recognizes a weekly figure reissued in place after several live panes agree', () => {
    expect(classifyWeekFall(figure(44, instant(NOW - 60_000)), figure(3, NOW), PLAN, NY, 4)).toBe('reissued')
  })

  it('discards a five-hour face that resolves beyond the active window horizon', () => {
    const stale = reading('idle:p1', 48, 'scrape', 'idle')
    expect(isCurrent(stale, NOW, NY)).toBe(false)
  })

  it.todo('drops idle-pane readings before they reach the live payload set; daemon pane-state seam')
})
