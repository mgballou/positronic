import { describe, expect, it } from 'vitest'

import { UnreadableClockFace } from '../src/errors.js'
import { clockFace, instant, paneId, percent, zone } from '../src/primitives.js'
import type { WindowReading } from '../src/window.js'
import {
  WINDOW_LENGTH,
  WINDOW_SLACK,
  isCurrent,
  parseClockFace,
  resolveFace,
  weekReading,
} from '../src/window.js'

const EASTERN = zone('America/New_York')

const CP2_NOW = instant(1_787_464_966_000)
const CP3_NOW = instant(1_787_475_720_000)
const CP4_NOW = instant(1_787_497_694_000)

const reading = (
  face: string,
  at: number,
  state: 'working' | 'idle' | 'done',
): WindowReading => ({
  kind: 'reading',
  percent: percent(50),
  resetFace: clockFace(face),
  readAt: instant(at),
  source: paneId('wG:p1'),
  paneState: state,
})

const weeklyReading = (
  week: number,
  state: 'working' | 'idle' | 'done',
  instrument: 'payload' | 'scrape',
): WindowReading => ({
  kind: 'reading',
  percent: percent(50),
  resetFace: clockFace('5:00am'),
  weekPercent: percent(week),
  instrument,
  readAt: instant(CP2_NOW),
  source: paneId('wG:p1'),
  paneState: state,
})

describe('parsing a clock face', () => {
  it('reads midnight', () => {
    expect(parseClockFace(clockFace('12:00am'))).toEqual({ hour: 0, minute: 0 })
  })

  it('reads noon', () => {
    expect(parseClockFace(clockFace('12:00pm'))).toEqual({ hour: 12, minute: 0 })
  })

  it('reads a morning face', () => {
    expect(parseClockFace(clockFace('5:00am'))).toEqual({ hour: 5, minute: 0 })
  })

  it('reads an evening face', () => {
    expect(parseClockFace(clockFace('9:45pm'))).toEqual({ hour: 21, minute: 45 })
  })

  it('reads a padded hour', () => {
    expect(parseClockFace(clockFace('05:00am'))).toEqual({ hour: 5, minute: 0 })
  })

  it('refuses an hour outside a clock face', () => {
    expect(parseClockFace(clockFace('13:00am'))).toBeNull()
  })

  it('refuses a face with no meridiem', () => {
    expect(parseClockFace(clockFace('05:00'))).toBeNull()
  })

  it('refuses prose', () => {
    expect(parseClockFace(clockFace('resets soon'))).toBeNull()
  })
})

describe('resolving a face to an instant', () => {
  it('takes this morning when the face is still ahead', () => {
    expect(resolveFace(clockFace('5:00am'), CP2_NOW, EASTERN)).toBe(1_787_475_600_000)
  })

  it('takes the following midnight when midnight has passed', () => {
    expect(resolveFace(clockFace('12:00am'), CP3_NOW, EASTERN)).toBe(1_787_544_000_000)
  })

  it('takes tomorrow when the face is behind', () => {
    expect(resolveFace(clockFace('5:00am'), CP4_NOW, EASTERN)).toBe(1_787_562_000_000)
  })

  it('takes the instant itself when the face is exactly now', () => {
    expect(resolveFace(clockFace('5:00am'), instant(1_787_475_600_000), EASTERN)).toBe(
      1_787_475_600_000,
    )
  })

  it('answers in the zone it was given, not the machine default', () => {
    expect(resolveFace(clockFace('12:00am'), CP3_NOW, zone('UTC'))).toBe(1_787_529_600_000)
  })

  it('settles a spring-forward gap on the instant after the jump', () => {
    expect(resolveFace(clockFace('2:00am'), instant(1_772_947_800_000), EASTERN)).toBe(
      1_772_953_200_000,
    )
  })

  it('takes the earlier occurrence when a fall-back repeats the face', () => {
    expect(resolveFace(clockFace('1:00am'), instant(1_793_491_200_000), EASTERN)).toBe(
      1_793_509_200_000,
    )
  })

  it('refuses a face it cannot read', () => {
    expect(() => resolveFace(clockFace('resets soon'), CP3_NOW, EASTERN)).toThrow(
      UnreadableClockFace.painted('resets soon'),
    )
  })
})

describe('the horizon', () => {
  it('is five hours and ten minutes', () => {
    expect(WINDOW_LENGTH + WINDOW_SLACK).toBe(18_600_000)
  })
})

describe('currency of a reading', () => {
  it('keeps the 02:02 reading of 5:00am', () => {
    expect(isCurrent(reading('5:00am', 1_787_464_920_000, 'working'), CP2_NOW, EASTERN)).toBe(
      true,
    )
  })

  it('discards the 05:02 reading of 12:00am', () => {
    expect(isCurrent(reading('12:00am', 1_787_475_720_000, 'idle'), CP3_NOW, EASTERN)).toBe(
      false,
    )
  })

  it('discards a stale midnight at 11:08', () => {
    expect(isCurrent(reading('12:00am', 1_787_461_650_000, 'idle'), CP4_NOW, EASTERN)).toBe(
      false,
    )
  })

  it('discards a six-hour-old 5:00am at 11:08', () => {
    expect(isCurrent(reading('5:00am', 1_787_475_600_000, 'done'), CP4_NOW, EASTERN)).toBe(
      false,
    )
  })

  it('keeps a reading exactly on the horizon', () => {
    expect(
      isCurrent(
        reading('5:00am', 1_787_457_000_000, 'working'),
        instant(1_787_457_000_000),
        EASTERN,
      ),
    ).toBe(true)
  })

  it('never treats an absent reading as current', () => {
    expect(isCurrent({ kind: 'absent', source: paneId('wE:p2') }, CP3_NOW, EASTERN)).toBe(false)
  })

  it('never treats an unreadable face as current', () => {
    expect(
      isCurrent(reading('resets soon', 1_787_475_720_000, 'working'), CP3_NOW, EASTERN),
    ).toBe(false)
  })
})

describe('weekly reading selection', () => {
  it('ignores an idle-only weekly reading', () => {
    expect(weekReading([weeklyReading(48, 'idle', 'scrape')])).toBeNull()
  })

  it('keeps a working scrape when no working payload exists', () => {
    const weekly = weekReading([
      weeklyReading(48, 'idle', 'payload'),
      weeklyReading(6, 'working', 'scrape'),
    ])
    expect(weekly?.percent).toBe(6)
  })
})
