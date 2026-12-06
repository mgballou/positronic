import { describe, expect, it } from 'vitest'

import { InvalidIdentifier, InvalidPath, InvalidQuantity } from '../src/errors.js'
import {
  NO_DOLLARS,
  absPath,
  addTo,
  atPoints,
  costPerPoint,
  dollars,
  hours,
  instant,
  isAtLeast,
  mins,
  minusDollars,
  percent,
  plusDollars,
  secs,
  shortfall,
  since,
  taskId,
  url,
} from '../src/primitives.js'

describe('identifiers', () => {
  it('accepts an ordinary id', () => {
    expect(taskId('style-transfer-feminine-presentation')).toBe(
      'style-transfer-feminine-presentation',
    )
  })

  it('refuses an empty id', () => {
    expect(() => taskId('')).toThrow(InvalidIdentifier.empty('A task id'))
  })

  it('refuses a padded id', () => {
    expect(() => taskId(' one ')).toThrow(InvalidIdentifier.padded('A task id', ' one '))
  })
})

describe('time', () => {
  it('adds a span to an instant', () => {
    expect(addTo(instant(0), hours(5))).toBe(18_000_000)
  })

  it('reports a positive span for a later instant', () => {
    expect(since(instant(60_000), instant(0))).toBe(60_000)
  })

  it('reports a negative span for an earlier instant', () => {
    expect(since(instant(0), instant(60_000))).toBe(-60_000)
  })

  it('converts minutes', () => {
    expect(mins(10)).toBe(600_000)
  })

  it('converts seconds', () => {
    expect(secs(20)).toBe(20_000)
  })

  it('refuses a fractional instant', () => {
    expect(() => instant(1.5)).toThrow(InvalidQuantity.notInteger('An instant', 1.5))
  })
})

describe('money', () => {
  it('starts at nothing', () => {
    expect(NO_DOLLARS).toBe(0)
  })

  it('adds', () => {
    expect(plusDollars(dollars(11.16), dollars(2.84))).toBeCloseTo(14)
  })

  it('never goes below nothing', () => {
    expect(minusDollars(dollars(3), dollars(10))).toBe(0)
  })

  it('reports a shortfall as its own reading', () => {
    expect(shortfall(dollars(14), dollars(3))).toBe(11)
  })

  it('prices window points at a learned rate', () => {
    expect(atPoints(percent(43), costPerPoint(0.39))).toBeCloseTo(16.77)
  })

  it('compares', () => {
    expect(isAtLeast(dollars(14), dollars(14))).toBe(true)
  })

  it('refuses a negative amount', () => {
    expect(() => dollars(-1)).toThrow(InvalidQuantity.negative('A dollar amount', -1))
  })

  it('refuses a percentage past 100', () => {
    expect(() => percent(101)).toThrow(InvalidQuantity.outOfRange('A percentage', 101, 0, 100))
  })
})

describe('paths', () => {
  it('accepts an absolute path', () => {
    expect(absPath('/var/runs')).toBe('/var/runs')
  })

  it('refuses a relative path', () => {
    expect(() => absPath('var/runs')).toThrow(InvalidPath.notAbsolute('var/runs'))
  })

  it('accepts a url with a scheme', () => {
    expect(url('https://example.test/a')).toBe('https://example.test/a')
  })

  it('refuses a url without one', () => {
    expect(() => url('example.test/a')).toThrow(InvalidPath.notAUrl('example.test/a'))
  })
})
