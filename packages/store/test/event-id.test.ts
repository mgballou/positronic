import { describe, expect, it } from 'vitest'

import { instant } from '@positronic/deciding'
import type { EventDraft, EventId } from '@positronic/deciding'

import { InvalidOrdinal } from '../src/errors.js'
import { EVENT_ID_WIDTH, sequentialEventId, stamp } from '../src/event-id.js'

describe('sequentialEventId', () => {
  it('uses a zero-padded, one-based ordinal', () => {
    expect(sequentialEventId(1)).toBe('000000000001')
    expect(sequentialEventId(23)).toBe('000000000023')
  })

  it('refuses a fractional ordinal', () => {
    expect(() => sequentialEventId(1.5)).toThrow(InvalidOrdinal.notWhole(1.5))
  })

  it('refuses an ordinal below one', () => {
    expect(() => sequentialEventId(0)).toThrow(InvalidOrdinal.belowOne(0))
  })

  it('uses a fixed width of 12 digits', () => {
    expect(EVENT_ID_WIDTH).toBe(12)
  })
})

describe('stamp', () => {
  const baseDraft: EventDraft = {
    kind: 'run.started',
    at: instant(1_787_460_000_000),
    origin: { kind: 'schedule' },
    causedBy: null,
  }

  it('returns an Event with the given id from an EventDraft', () => {
    const draft = { ...baseDraft }
    const event = stamp(draft, '000000000001' as EventId)

    expect(event.id).toBe('000000000001')
    expect(event.kind).toBe('run.started')
  })

  it('preserves every draft field', () => {
    const draft = { ...baseDraft }
    const event = stamp(draft, '000000000002' as EventId)

    expect(event.kind).toBe('run.started')
    expect((event as { origin: unknown }).origin).toEqual({ kind: 'schedule' })
    expect((event as { causedBy: unknown }).causedBy).toBeNull()
  })

  it('does not mutate the draft', () => {
    const draft = { ...baseDraft }
    stamp(draft, '000000000003' as EventId)

    expect('id' in draft).toBe(false)
  })

  it('is a plain object, not a special class', () => {
    const draft = { ...baseDraft }
    const event = stamp(draft, '000000000004' as EventId)

    expect(Object.getPrototypeOf(event)).toBe(Object.prototype)
  })
})
