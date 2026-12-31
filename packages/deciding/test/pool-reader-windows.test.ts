/**
 * A version 2 answer from a reader command: any windows, each with a length, a
 * percent, a reset and a name. What is refused names the field at fault.
 */
import { describe, expect, it } from 'vitest'

import type { PoolRead, ReaderShareTerms } from '../src/pool-reader.js'
import { readPoolPrint, readerPoolReading } from '../src/pool-reader.js'
import { instant, percent } from '../src/primitives.js'
import { DEFAULT_WEEK_PLAN } from '../src/week.js'

const HOUR = 60 * 60 * 1000
const NOW = instant(Date.UTC(2026, 8, 25, 5, 44))
const TERMS: ReaderShareTerms = { anchor: NOW, plan: DEFAULT_WEEK_PLAN, ceiling: percent(95), override: false }

const daily = { name: 'daily', minutes: 1440, percent: 40, resetsAt: NOW + 6 * HOUR }
const hourly = { name: 'hourly', minutes: 60, percent: 20, resetsAt: NOW + HOUR }
/** Opened an hour ago, so the day share is a seventh. */
const week = { name: 'all models', minutes: 10_080, percent: 10, resetsAt: NOW + 167 * HOUR }

const v2 = (...windows: unknown[]) => ({ version: 2, windows })
const readOf = (print: unknown): PoolRead => {
  const answer = readPoolPrint(print)
  if (answer.kind === 'refused') throw new Error(answer.why)
  return answer.read
}
const whyOf = (print: unknown): string => {
  const answer = readPoolPrint(print)
  return answer.kind === 'refused' ? answer.why : 'read'
}
const held = (print: unknown, terms: Partial<ReaderShareTerms> = {}) =>
  readerPoolReading(readOf(print), NOW, { ...TERMS, ...terms }, 95)

describe('a version 2 answer', () => {
  it('is read as the windows it lists, with readAt and stale as in version 1', () => {
    expect(readOf(v2(daily, { ...hourly, resetsAt: null }))).toEqual({ windows: [daily, { ...hourly, resetsAt: null }] })
    expect(readOf(v2({ ...daily, resetsAt: '2026-09-25T09:00:00Z' }))).toMatchObject({ windows: [{ resetsAt: Date.UTC(2026, 8, 25, 9) }] })
    expect(readOf({ ...v2(daily), readAt: Number(NOW), stale: 'two hours old' })).toMatchObject({ readAt: NOW, stale: true })
  })

  it.each([
    ['an unknown version', { ...v2(daily), version: 3 }, 'version'],
    ['a version that is not a number', { ...v2(daily), version: '2' }, 'version'],
    ['no window list', { version: 2 }, 'windows'],
    ['an empty list', v2(), 'windows'],
    ['a window that is not an object', v2(daily, 40), 'windows[1]'],
    ['a missing length', v2(daily, { ...hourly, minutes: undefined }), 'windows[1].minutes'],
    ['a length of zero', v2({ ...daily, minutes: 0 }), 'windows[0].minutes'],
    ['a percent over 100', v2({ ...daily, percent: 101 }), 'windows[0].percent'],
    ['a negative percent', v2({ ...daily, percent: -1 }), 'windows[0].percent'],
    ['a missing percent', v2({ ...daily, percent: undefined }), 'windows[0].percent'],
    ['a missing reset', v2({ ...daily, resetsAt: undefined }), 'windows[0].resetsAt'],
    ['a reset in epoch seconds', v2({ ...daily, resetsAt: Number(NOW) / 1000 }), 'windows[0].resetsAt'],
    ['a reset past any date', v2({ ...daily, resetsAt: 1e300 }), 'windows[0].resetsAt'],
    ['no name', v2({ ...daily, name: '' }), 'windows[0].name'],
    ['a name of two lines', v2({ ...daily, name: 'daily\nlimit' }), 'windows[0].name'],
    ['one name twice', v2(daily, { ...hourly, name: 'daily' }), 'windows[1].name'],
  ])('is refused for %s, with the field named', (_, print, field) => {
    expect(whyOf(print).split(' ')[0]).toBe(field)
  })
})

describe('a version 1 answer', () => {
  const old = { fiveHourPct: 12, weekPct: 37, resetsAt: 1790480144968 }

  it('is read as before, whether or not it states its version', () => {
    const figures = { fiveHour: 12, week: 37, weekResetsAt: 1790480144968 }
    expect(readOf(old)).toEqual(figures)
    expect(readOf({ ...old, version: 1 })).toEqual(figures)
    expect(readOf({ ...old, weekPct: 105 })).toMatchObject({ week: 105 })
  })

  it.each([
    [{ ...old, fiveHourPct: '12' }, 'fiveHourPct'],
    [{ ...old, weekPct: Number.NaN }, 'weekPct'],
    [{ ...old, resetsAt: 'Saturday' }, 'resetsAt'],
    [{}, 'fiveHourPct'],
    [[], 'the'],
  ])('is refused with the field named: %j', (print, field) => {
    expect(whyOf(print).split(' ')[0]).toBe(field)
  })
})

describe('the window that holds the pool', () => {
  it('is the fullest one, and is named', () => {
    expect(held(v2(hourly, { ...daily, percent: 96 }))).toMatchObject({ percent: 96, paceGap: null, window: 'daily', resetsAt: daily.resetsAt })
    expect(held(v2({ ...hourly, percent: 97 }, { ...daily, percent: 96 }))).toMatchObject({ percent: 97, window: 'hourly' })
  })

  it('is the first listed when two are equally full', () => {
    expect(held(v2({ ...daily, percent: 50 }, { ...hourly, percent: 50 })).window).toBe('daily')
    expect(held(v2({ ...hourly, percent: 50 }, { ...daily, percent: 50 })).window).toBe('hourly')
  })

  it('leaves out a window whose reset has passed', () => {
    const over = { ...daily, percent: 100, resetsAt: NOW - 1 }
    expect(held(v2(over, hourly))).toMatchObject({ percent: 20, window: 'hourly' })
    expect(held(v2(over))).toEqual({ percent: null, paceGap: null })
  })

  it('names five hours and a week by their length, as the Codex reader does', () => {
    expect(held(v2({ ...hourly, name: 'session', minutes: 300, percent: 90 }))).toMatchObject({ held: 'five-hour', window: 'session' })
    expect(held(v2(week), { pace: 'none' })).toMatchObject({ percent: 10, held: 'week', window: 'all models' })
  })

  it('holds a seven-day window to its day share, and no other length', () => {
    expect(held(v2({ ...week, percent: 20 }))).toMatchObject({ percent: 100, held: 'day-share', window: 'all models' })
    expect(held(v2({ ...daily, percent: 60 })).percent).toBe(60)
  })

  it('reads two weekly limits, and the one further ahead of its share holds', () => {
    const read = held(v2(week, { ...week, name: 'large model', percent: 13 }))
    expect(read).toMatchObject({ held: 'day-share', window: 'large model' })
    expect(read.paceGap).toBeCloseTo(1.2857, 3)
  })

  it('is named for a version 1 answer too', () => {
    expect(held({ fiveHourPct: 97, weekPct: 1, resetsAt: null })).toMatchObject({ percent: 97, held: 'five-hour', window: 'five-hour' })
  })
})
