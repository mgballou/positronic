import { describe, expect, it } from 'vitest'

import {
  InvalidOrdinal,
  LogClosed,
  LogUnavailable,
  StoreError,
} from '../src/errors.js'

describe('StoreError', () => {
  it('is an Error subclass', () => {
    const err = InvalidOrdinal.notWhole(1.5)
    expect(err).toBeInstanceOf(Error)
  })
})

describe('InvalidOrdinal', () => {
  it('has kind "invalid-ordinal"', () => {
    expect(InvalidOrdinal.notWhole(1.5).kind).toBe('invalid-ordinal')
  })

  it('reports a non-whole value in its message', () => {
    const err = InvalidOrdinal.notWhole(1.5)
    expect(err.message).toContain('1.5')
    expect(err.message).toContain('whole number')
  })

  it('reports a below-one value in its message', () => {
    const err = InvalidOrdinal.belowOne(0)
    expect(err.message).toContain('0')
    expect(err.message).toContain('from one')
  })

  it('is a StoreError', () => {
    expect(InvalidOrdinal.belowOne(-1)).toBeInstanceOf(StoreError)
  })

  it('is an Error', () => {
    expect(InvalidOrdinal.belowOne(-1)).toBeInstanceOf(Error)
  })
})

describe('LogUnavailable', () => {
  it('has kind "log-unavailable"', () => {
    expect(LogUnavailable.cannotOpen('x', 'boom').kind).toBe('log-unavailable')
  })

  it('includes the path in its message', () => {
    const err = LogUnavailable.cannotOpen('/a/b', 'permission denied')
    expect(err.message).toContain('/a/b')
  })

  it('includes the detail in its message', () => {
    const err = LogUnavailable.cannotRead('/a/b', 'not found')
    expect(err.message).toContain('not found')
  })

  it('carries the optional error code', () => {
    const err = LogUnavailable.cannotWrite('/a/b', 'busy', 'EBUSY')
    expect(err.code).toBe('EBUSY')
  })

  it('leaves code undefined when omitted', () => {
    const err = LogUnavailable.cannotOpen('/a/b', 'boom')
    expect(err.code).toBeUndefined()
  })

  it('is a StoreError', () => {
    expect(LogUnavailable.cannotOpen('x', 'boom')).toBeInstanceOf(StoreError)
  })

  it('is an Error', () => {
    expect(LogUnavailable.cannotOpen('x', 'boom')).toBeInstanceOf(Error)
  })
})

describe('LogClosed', () => {
  it('has kind "log-closed"', () => {
    expect(LogClosed.at('x').kind).toBe('log-closed')
  })

  it('includes the path in its message', () => {
    const err = LogClosed.at('/a/b')
    expect(err.message).toContain('/a/b')
    expect(err.message).toContain('closed')
  })

  it('is a StoreError', () => {
    expect(LogClosed.at('x')).toBeInstanceOf(StoreError)
  })

  it('is an Error', () => {
    expect(LogClosed.at('x')).toBeInstanceOf(Error)
  })
})
