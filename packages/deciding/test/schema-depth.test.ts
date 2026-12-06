import { describe, expect, it } from 'vitest'

import { z } from 'zod'

import { eventId, instant } from '../src/primitives.js'
import { answerAt, questionsFor } from '../src/schema.js'
import { shadowReport } from '../src/typed-decision.js'
import type { Event } from '../src/event.js'

describe('questionsFor reads schemas structurally', () => {
  it('reports a missing schema definition as opaque', () => {
    expect(questionsFor({ description: 'lost definition' }, 'field')).toEqual([
      { path: 'field', ask: 'opaque', why: 'not a schema', about: '' },
    ])
  })

  it('reports a definition with the wrong shape as opaque', () => {
    expect(questionsFor({ def: null }, 'field')).toEqual([
      { path: 'field', ask: 'opaque', why: 'not a schema', about: '' },
    ])
  })

  it('reports an object with a missing or wrong-type shape', () => {
    expect(questionsFor({ def: { type: 'object', shape: 3 }, description: 'config' }, 'root')).toEqual(
      [{ path: 'root', ask: 'opaque', why: 'object with no shape', about: 'config' }],
    )
  })

  it('accepts an empty object shape and asks no questions', () => {
    expect(questionsFor({ def: { type: 'object', shape: {} } })).toEqual([])
  })

  it('keeps a question for every declared key, including additional keys', () => {
    expect(questionsFor(z.object({ required: z.string(), additional: z.number() }))).toEqual([
      { path: 'required', ask: 'text', about: '' },
      { path: 'additional', ask: 'number', whole: false, about: '' },
    ])
  })

  it('reports an unknown kind with the schema description', () => {
    expect(
      questionsFor({ def: { type: 'future-kind' }, description: 'new schema version' }, 'field'),
    ).toEqual([
      { path: 'field', ask: 'opaque', why: 'no control for a future-kind', about: 'new schema version' },
    ])
  })

  it('treats malformed number checks as a non-whole number', () => {
    expect(questionsFor({ def: { type: 'number', checks: 'safeint' } }, 'count')).toEqual([
      { path: 'count', ask: 'number', whole: false, about: '' },
    ])
  })

  it('leaves unions without exactly one non-null alternative opaque', () => {
    expect(questionsFor(z.union([z.string(), z.number(), z.null()]))[0]).toEqual({
      path: '',
      ask: 'opaque',
      why: 'no control for a union',
      about: '',
    })
    expect(questionsFor(z.union([z.string(), z.number()]))[0]?.ask).toBe('opaque')
  })
})

describe('answerAt replaces a non-object on the way to a nested answer', () => {
  it('starts a fresh nested object when the existing value is not an object', () => {
    expect(answerAt({ agent: 'old value' }, 'agent.name', 'new value')).toEqual({
      agent: { name: 'new value' },
    })
  })

  it('ignores a trailing empty path segment', () => {
    expect(answerAt({ agent: { name: 'kept' } }, 'agent.', 'ignored')).toEqual({
      agent: { name: 'kept' },
    })
  })
})

describe('shadowReport ignores other event kinds', () => {
  it('counts only shadowed decisions', () => {
    const started: Event = {
      id: eventId('started'),
      at: instant(0),
      kind: 'run.started',
      origin: { kind: 'schedule' },
      causedBy: null,
    }

    expect(shadowReport([started])).toEqual({
      consultations: 0,
      agreements: 0,
      disagreements: 0,
      shadowNoWhenPrimaryYes: 0,
    })
  })
})
