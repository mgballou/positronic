import { describe, expect, it } from 'vitest'

import { InvalidIdentifier, InvalidPath, InvalidQuantity } from '../src/errors.js'
import {
  absPath,
  addTo,
  agentName,
  atPoints,
  clockFace,
  costPerPoint,
  dollars,
  duration,
  earliest,
  eventId,
  hours,
  instant,
  isAfter,
  isAtLeast,
  isAtOrAfter,
  isBefore,
  laneId,
  latest,
  lockId,
  millis,
  mins,
  minusDollars,
  NO_DOLLARS,
  overdrawnBy,
  paneId,
  percent,
  plusDollars,
  plusDuration,
  runId,
  secs,
  sessionId,
  shortfall,
  since,
  sourceId,
  spentShare,
  spentShareOf,
  subtractFrom,
  taskId,
  longer,
  ruleId,
  url,
  zone,
} from '../src/primitives.js'

describe('all branded identifiers', () => {
  const constructors = [
    [taskId, 'A task id'],
    [paneId, 'A pane id'],
    [runId, 'A run id'],
    [agentName, 'An agent name'],
    [sessionId, 'A session id'],
    [sourceId, 'A source id'],
    [laneId, 'A lane id'],
    [eventId, 'An event id'],
    [ruleId, 'A rule id'],
    [lockId, 'A lock id'],
  ] as const

  it.each(constructors)('accepts an unpadded value for %s', (construct) => {
    expect(construct('value-1')).toBe('value-1')
  })

  it.each(constructors)('rejects empty input for %s', (construct, label) => {
    expect(() => construct('')).toThrow(InvalidIdentifier.empty(label))
  })

  it.each(constructors)('rejects padded input for %s', (construct, label) => {
    expect(() => construct(' value ')).toThrow(InvalidIdentifier.padded(label, ' value '))
  })

  it('accepts clock faces and zones without interpreting their contents', () => {
    expect(clockFace('not-a-clock')).toBe('not-a-clock')
    expect(zone('Not/An-Iana-Zone')).toBe('Not/An-Iana-Zone')
  })

  it.each([
    [clockFace, 'A clock face'],
    [zone, 'A zone'],
  ] as const)('rejects empty and padded values for %s', (construct, label) => {
    expect(() => construct('')).toThrow(InvalidIdentifier.empty(label))
    expect(() => construct(' UTC ')).toThrow(InvalidIdentifier.padded(label, ' UTC '))
  })
})

describe('time quantity validation and conversion', () => {
  it.each([
    [instant, 'An instant'],
    [duration, 'A duration'],
  ] as const)('requires finite integer milliseconds for %s', (construct, label) => {
    expect(construct(0)).toBe(0)
    expect(construct(-1)).toBe(-1)
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => construct(value)).toThrow(InvalidQuantity.notFinite(label, value))
    }
    expect(() => construct(1.5)).toThrow(InvalidQuantity.notInteger(label, 1.5))
  })

  it('converts each unit and rejects fractional or overflowing milliseconds', () => {
    expect(millis(12)).toBe(12)
    expect(secs(2)).toBe(2_000)
    expect(mins(3)).toBe(180_000)
    expect(hours(4)).toBe(14_400_000)
    expect(() => secs(0.0001)).toThrow(InvalidQuantity.notInteger('A duration', 0.1))
    expect(() => hours(Number.MAX_VALUE)).toThrow(
      InvalidQuantity.notFinite('A duration', Number.POSITIVE_INFINITY),
    )
  })

  it('adds, subtracts and measures spans, rejecting results outside the instant range', () => {
    expect(addTo(instant(10), duration(3))).toBe(13)
    expect(subtractFrom(instant(10), duration(3))).toBe(7)
    expect(since(instant(7), instant(10))).toBe(-3)
    expect(() => addTo(instant(Number.MAX_VALUE), duration(Number.MAX_VALUE))).toThrow(
      InvalidQuantity.notFinite('An instant', Number.POSITIVE_INFINITY),
    )
    expect(() => subtractFrom(instant(-Number.MAX_VALUE), duration(Number.MAX_VALUE))).toThrow(
      InvalidQuantity.notFinite('An instant', Number.NEGATIVE_INFINITY),
    )
    expect(() => since(instant(Number.MAX_VALUE), instant(-Number.MAX_VALUE))).toThrow(
      InvalidQuantity.notFinite('A duration', Number.POSITIVE_INFINITY),
    )
    expect(() => plusDuration(duration(Number.MAX_VALUE), duration(Number.MAX_VALUE))).toThrow(
      InvalidQuantity.notFinite('A duration', Number.POSITIVE_INFINITY),
    )
  })

  it('compares instants and selects both sides, including ties', () => {
    const early = instant(10)
    const late = instant(20)
    expect(isBefore(early, late)).toBe(true)
    expect(isBefore(late, early)).toBe(false)
    expect(isAfter(late, early)).toBe(true)
    expect(isAfter(early, late)).toBe(false)
    expect(isAtOrAfter(late, early)).toBe(true)
    expect(isAtOrAfter(early, late)).toBe(false)
    expect(isAtOrAfter(early, early)).toBe(true)
    expect(earliest(early, late)).toBe(early)
    expect(earliest(late, early)).toBe(early)
    expect(earliest(early, early)).toBe(early)
    expect(latest(late, early)).toBe(late)
    expect(latest(early, late)).toBe(late)
    expect(latest(late, late)).toBe(late)
  })

  it('chooses the longer signed duration and retains the first on a tie', () => {
    expect(longer(duration(8), duration(3))).toBe(8)
    expect(longer(duration(3), duration(8))).toBe(8)
    expect(longer(duration(-3), duration(-8))).toBe(-3)
    expect(longer(duration(3), duration(3))).toBe(3)
    expect(plusDuration(duration(2), duration(3))).toBe(5)
  })
})

describe('money and spent shares', () => {
  it('validates dollar amounts and rates while allowing zero and fractions', () => {
    expect(dollars(0)).toBe(NO_DOLLARS)
    expect(dollars(0.25)).toBe(0.25)
    expect(costPerPoint(0)).toBe(0)
    expect(costPerPoint(0.25)).toBe(0.25)
    for (const [construct, label] of [
      [dollars, 'A dollar amount'],
      [costPerPoint, 'A cost per point'],
    ] as const) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => construct(value)).toThrow(InvalidQuantity.notFinite(label, value))
      }
      expect(() => construct(-0.01)).toThrow(InvalidQuantity.negative(label, -0.01))
    }
  })

  it('enforces the inclusive percentage range', () => {
    expect(percent(0)).toBe(0)
    expect(percent(100)).toBe(100)
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => percent(value)).toThrow(InvalidQuantity.notFinite('A percentage', value))
    }
    for (const value of [-1, 101]) {
      expect(() => percent(value)).toThrow(InvalidQuantity.outOfRange('A percentage', value, 0, 100))
    }
  })

  it('accepts spent shares over 100 but rejects negative and non-finite values', () => {
    expect(spentShare(0)).toBe(0)
    expect(spentShare(100)).toBe(100)
    expect(spentShare(125.5)).toBe(125.5)
    expect(spentShareOf(percent(100))).toBe(100)
    expect(overdrawnBy(spentShare(99))).toBe(0)
    expect(overdrawnBy(spentShare(100))).toBe(0)
    expect(overdrawnBy(spentShare(125))).toBe(25)
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => spentShare(value)).toThrow(InvalidQuantity.notFinite('A spent share', value))
    }
    expect(() => spentShare(-1)).toThrow(InvalidQuantity.negative('A spent share', -1))
  })

  it('clamps subtraction and shortfall at zero and reports positive remainders', () => {
    expect(minusDollars(dollars(3), dollars(3))).toBe(0)
    expect(minusDollars(dollars(8), dollars(3))).toBe(5)
    expect(shortfall(dollars(3), dollars(3))).toBe(0)
    expect(shortfall(dollars(8), dollars(3))).toBe(5)
    expect(isAtLeast(dollars(4), dollars(3))).toBe(true)
    expect(isAtLeast(dollars(3), dollars(3))).toBe(true)
    expect(isAtLeast(dollars(3), dollars(4))).toBe(false)
  })

  it('rejects non-finite results from addition and point pricing', () => {
    expect(() => plusDollars(dollars(Number.MAX_VALUE), dollars(Number.MAX_VALUE))).toThrow(
      InvalidQuantity.notFinite('A dollar amount', Number.POSITIVE_INFINITY),
    )
    expect(() => atPoints(percent(100), costPerPoint(Number.MAX_VALUE))).toThrow(
      InvalidQuantity.notFinite('A dollar amount', Number.POSITIVE_INFINITY),
    )
  })
})

describe('absolute paths and URLs', () => {
  it('accepts root and rejects padded or empty paths before checking absoluteness', () => {
    expect(absPath('/')).toBe('/')
    expect(() => absPath('')).toThrow(InvalidIdentifier.empty('A path'))
    expect(() => absPath(' /tmp ')).toThrow(InvalidIdentifier.padded('A path', ' /tmp '))
    expect(() => absPath('tmp')).toThrow(InvalidPath.notAbsolute('tmp'))
  })

  it('accepts schemes with permitted characters and rejects malformed schemes', () => {
    expect(url('HTTP+2.-:payload')).toBe('HTTP+2.-:payload')
    expect(() => url('')).toThrow(InvalidIdentifier.empty('A url'))
    expect(() => url(' https://example.test ')).toThrow(
      InvalidIdentifier.padded('A url', ' https://example.test '),
    )
    for (const value of ['example.test/a', '1scheme:value', '+scheme:value']) {
      expect(() => url(value)).toThrow(InvalidPath.notAUrl(value))
    }
  })
})
