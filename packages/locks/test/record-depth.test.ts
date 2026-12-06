import { describe, expect, it } from 'vitest'

import { LOCK_FORMAT, LockFormatRefused, LockUnreadable, parseLock } from '../src/index.js'
import { serializeLock } from '../src/record.js'
import { handRecord } from './helpers.js'

describe('lock record text', () => {
  it('round trips a valid record and writes the trailing newline', () => {
    const record = parseLock('gpu.json', JSON.stringify(handRecord()))

    expect(parseLock('gpu.json', serializeLock(record))).toEqual(record)
    expect(serializeLock(record).endsWith('\n')).toBe(true)
  })

  it('refuses a record with no format', () => {
    const raw = JSON.stringify({ kind: 'resource', resource: 'gpu' })

    expect(() => parseLock('gpu.json', raw)).toThrow(LockFormatRefused)
  })

  it.each(['', '{"format":'])('marks empty or malformed text as unreadable: %j', (raw) => {
    expect(() => parseLock('gpu.json', raw)).toThrow(LockUnreadable)
  })

  it.each(['null', '[]', '"record"', '{}'])(
    'refuses JSON without an object format field: %s',
    (raw) => {
      try {
        parseLock('gpu.json', raw)
        throw new Error('expected a foreign record to be refused')
      } catch (error) {
        expect(error).toBeInstanceOf(LockFormatRefused)
        expect(error).toMatchObject({ path: 'gpu.json', found: '(none)', expected: LOCK_FORMAT })
      }
    },
  )

  it.each([LOCK_FORMAT - 1, LOCK_FORMAT + 1])('refuses foreign format %i', (format) => {
    expect(() => parseLock('gpu.json', JSON.stringify({ format }))).toThrow(
      new LockFormatRefused('gpu.json', String(format), LOCK_FORMAT),
    )
  })

  it('marks an invalid current-format record as unreadable', () => {
    const raw = JSON.stringify({ ...handRecord(), paths: [] })

    expect(() => parseLock('gpu.json', raw)).toThrow(LockUnreadable)
  })
})
