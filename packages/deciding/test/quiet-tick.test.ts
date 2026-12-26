/** What the loop asks on every tick must not cost more for each waiting row, or for a longer run. */

import { afterEach, expect, it, vi } from 'vitest'

import type { Signal } from '../src/completion.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, lastSignalOf } from '../src/event.js'
import { clockFace, costPerPoint, instant, mins, paneId, percent, taskId, zone } from '../src/primitives.js'
import { weekAgainstCap } from '../src/run-budget.js'
import { wallAt } from '../src/window.js'

const NOW = Date.UTC(2026, 8, 2, 10, 0)

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + 8 * 3_600_000),
  concurrency: 3,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill: true,
  week: {
    resets: { day: 'tuesday', at: clockFace('05:00') },
    humanReservePct: 3,
    noonDailyPct: 2.6,
    humanDay: { from: clockFace('08:00'), to: clockFace('22:00') },
    finalNightTakesAll: true,
  },
}

afterEach(() => { vi.restoreAllMocks() })

it('reads the time zone for the weekly cap once a tick, not once for each waiting row', () => {
  const state: RunState = {
    ...EMPTY_RUN_STATE(SEED),
    startedAt: instant(NOW - 1_800_000),
    week: { percent: percent(10), from: paneId('wG:p1'), readAt: instant(NOW), resetAt: null },
  }
  const formatted = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
  const tick = (now: number, rows: number) => {
    formatted.mockClear()
    const answers = Array.from({ length: rows }, () => weekAgainstCap(state, instant(now)))
    expect(answers[0]).not.toBeNull()
    expect(new Set(answers.map((answer) => answer?.cap)).size).toBe(1)
    return formatted.mock.calls.length
  }
  tick(NOW, 1)

  const forOneRow = tick(NOW + 1_000, 1)
  expect(tick(NOW + 2_000, 30)).toBe(forOneRow)
  expect(forOneRow).toBeLessThanOrEqual(5)
})

it('names the same wall time after many other instants', () => {
  const eastern = zone('America/New_York'), tokyo = zone('Asia/Tokyo')
  const wall = wallAt(instant(NOW), eastern)
  expect(wall).toMatchObject({ day: 2, hour: 6 })
  expect(wallAt(instant(NOW), tokyo)).toMatchObject({ day: 2, hour: 19 })
  for (let i = 1; i <= 2_500; i += 1) expect(wallAt(instant(NOW + i * 60_000), eastern).minute).toBe(i % 60)
  expect(wallAt(instant(NOW), eastern)).toEqual(wall)
})

it('reads a row\'s signals once until it gains one', () => {
  const task = taskId('alpha')
  let read = 0
  const counted = (signals: readonly Signal[]): readonly Signal[] => new Proxy(signals, {
    get(list, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) read += 1
      return Reflect.get(list, key, receiver) as unknown
    },
  })
  const signals = Array.from({ length: 500 }, (_, i): Signal => ({ kind: 'pane-painted', at: instant(NOW + i) }))
  const state: RunState = { ...EMPTY_RUN_STATE(SEED), signals: [{ task, signals: counted(signals) }] }

  for (let i = 0; i < 60; i += 1) expect(lastSignalOf(state, task)).toBe(signals.at(-1))
  expect(read).toBe(500)

  const later: Signal = { kind: 'file-changed', at: instant(NOW + 1_000) }
  expect(lastSignalOf({ ...state, signals: [{ task, signals: [...signals, later] }] }, task)).toBe(later)
})
