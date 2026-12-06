import { describe, expect, it } from 'vitest'

import { readingForPool } from '../../src/pool-budget.js'
import { clockFace, instant, mins, paneId, percent, spentShare } from '../../src/primitives.js'
import { poolWindowOf } from '../../src/pool-reader.js'
import { classifyWeekFall, DEFAULT_WEEK_PLAN } from '../../src/week.js'
import { weekReading } from '../../src/window.js'
import type { WindowReading } from '../../src/window.js'

const NOW = instant(Date.UTC(2026, 8, 4, 20, 44))
const RESET = instant(Date.UTC(2026, 8, 8, 13))
const ZONE = 'America/New_York' as never

const pane = (
  id: string,
  week: number,
  paneState: 'working' | 'idle',
  instrument: 'payload' | 'scrape',
): WindowReading => ({
  kind: 'reading',
  percent: percent(20),
  resetFace: clockFace('2:00pm'),
  weekPercent: percent(week),
  weekResetAt: RESET,
  instrument,
  readAt: NOW,
  source: paneId(id),
  paneState,
})

describe('FM-US-04 fresh window readings and evidenced reissues', () => {
  it('does not read a reissue or weekly roll as an unexplained fall', () => {
    expect(
      classifyWeekFall(
        { percent: percent(44), readAt: instant(NOW - mins(10)), resetAt: RESET },
        { percent: percent(3), readAt: NOW, resetAt: RESET },
        DEFAULT_WEEK_PLAN,
        ZONE,
        2,
      ),
    ).toBe('reissued')

    const lastWeek = instant(RESET - mins(1))
    expect(
      classifyWeekFall(
        { percent: percent(90), readAt: instant(lastWeek - mins(1)), resetAt: lastWeek },
        { percent: percent(2), readAt: RESET, resetAt: instant(RESET + mins(1)) },
        DEFAULT_WEEK_PLAN,
        ZONE,
        0,
      ),
    ).toBe('reset')
  })

  it('treats an unparseable status print as no reading', () => {
    expect(poolWindowOf({ fiveHourPct: '12%', weekPct: 37, resetsAt: 'Saturday' })).toBeNull()
    expect(poolWindowOf({ fiveHourPct: 12, weekPct: 37, resetsAt: 'Saturday' })).toBeNull()
  })

  it('does not trust stale pool figures or idle-pane figures over live evidence', () => {
    const stale = { shape: 'window' as const, percent: spentShare(96), readAt: instant(NOW - mins(16)) }
    expect(readingForPool('codex', { codex: stale }, undefined, NOW)).toBeNull()

    const weekly = weekReading([
      pane('idle-pane', 48, 'idle', 'scrape'),
      pane('working-pane', 6, 'working', 'payload'),
    ])
    expect(weekly?.percent).toBe(6)
    expect(weekly?.from).toBe('working-pane')
  })

  it('prefers a working payload over a higher working scrape', () => {
    const weekly = weekReading([
      pane('scrape-pane', 48, 'working', 'scrape'),
      pane('payload-pane', 6, 'working', 'payload'),
    ])
    expect(weekly?.percent).toBe(6)
    expect(weekly?.from).toBe('payload-pane')
  })

  it('ignores two scrapes from an idle pane when choosing a working scrape', () => {
    const weekly = weekReading([
      pane('idle-scrape', 48, 'idle', 'scrape'),
      pane('working-scrape', 6, 'working', 'scrape'),
    ])
    expect(weekly?.percent).toBe(6)
    expect(weekly?.from).toBe('working-scrape')
  })

  it('returns no weekly reading when the only scrape is idle', () => {
    expect(weekReading([pane('idle-scrape', 48, 'idle', 'scrape')])).toBeNull()
  })
})
