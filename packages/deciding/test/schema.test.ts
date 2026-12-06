import { describe, expect, it } from 'vitest'

import { z } from 'zod'

import { ConfigV1 } from '../src/config.js'
import { answerAt, questionsFor } from '../src/schema.js'

const paths = (schema: unknown): readonly string[] => questionsFor(schema).map((q) => q.path)

describe('the questions ConfigV1 declares', () => {
  it('asks about the agent name', () => {
    expect(paths(ConfigV1)).toContain('agent.name')
  })

  it('asks about the agent repo', () => {
    expect(paths(ConfigV1)).toContain('agent.repo')
  })

  it('asks about the zone', () => {
    expect(paths(ConfigV1)).toContain('zone')
  })

  it('asks about the lanes', () => {
    expect(paths(ConfigV1)).toContain('lanes')
  })

  it('asks about the window ceiling', () => {
    expect(paths(ConfigV1)).toContain('budget.windowCeilingPct')
  })

  it('asks about the seed rate', () => {
    expect(paths(ConfigV1)).toContain('budget.dollarsPerAgentMinute')
  })

  it('asks about nothing else', () => {
    expect(paths(ConfigV1)).toHaveLength(6)
  })

  it('does not ask about the version, which the schema supplies', () => {
    expect(paths(ConfigV1)).not.toContain('version')
  })

  it('does not ask about sources, which default to none', () => {
    expect(paths(ConfigV1)).not.toContain('sources')
  })

  it('does not ask about the recovery table, which defaults to the shipped one', () => {
    expect(paths(ConfigV1)).not.toContain('recovery')
  })

  it('does not ask about the ui theme, which is optional', () => {
    expect(paths(ConfigV1)).not.toContain('ui')
  })

  it('carries what the schema says about a field', () => {
    const found = questionsFor(ConfigV1).find((q) => q.path === 'agent.name')
    expect(found?.about).toBe('the named session the daemon wakes')
  })

  it('renders no control this asker cannot answer', () => {
    expect(questionsFor(ConfigV1).filter((q) => q.ask === 'opaque')).toHaveLength(0)
  })
})

describe('a record asks about one entry', () => {
  const lanes = questionsFor(ConfigV1).find((q) => q.path === 'lanes')

  it('is asked once per entry the author names', () => {
    expect(lanes?.ask).toBe('each')
  })

  it('carries the cron', () => {
    expect(lanes?.ask === 'each' ? lanes.of.map((q) => q.path) : []).toContain('cron')
  })

  it('carries the deadline', () => {
    expect(lanes?.ask === 'each' ? lanes.of.map((q) => q.path) : []).toContain('until')
  })

  it('asks for the deadline as a time, though it may be answered with none', () => {
    // M6-01 — `until` is a union with `null`, and a union renders no control.
    const field = lanes?.ask === 'each' ? lanes.of.find((q) => q.path === 'until') : undefined
    expect(field?.ask).toBe('text')
  })

  it('carries what the union says about itself down to that question', () => {
    const field = lanes?.ask === 'each' ? lanes.of.find((q) => q.path === 'until') : undefined
    expect(field?.about).toContain('null means the lane has no cutoff')
  })

  it('reads concurrency as a whole number', () => {
    const field =
      lanes?.ask === 'each' ? lanes.of.find((q) => q.path === 'concurrency') : undefined
    expect(field?.ask === 'number' ? field.whole : null).toBe(true)
  })
})

describe('what a wrapper means', () => {
  it('asks nothing about a field with a default', () => {
    expect(questionsFor(z.object({ a: z.string().default('x') }))).toHaveLength(0)
  })

  it('asks nothing about an optional field', () => {
    expect(questionsFor(z.object({ a: z.string().optional() }))).toHaveLength(0)
  })

  it('asks nothing about a literal', () => {
    expect(questionsFor(z.object({ a: z.literal(1) }))).toHaveLength(0)
  })

  it('asks about a required field beside them', () => {
    expect(paths(z.object({ a: z.string().default('x'), b: z.string() }))).toEqual(['b'])
  })

  it('offers the choices an enum declares', () => {
    const q = questionsFor(z.object({ a: z.enum(['one', 'two']) }))[0]
    expect(q?.ask === 'choice' ? q.options : []).toEqual(['one', 'two'])
  })

  it('says so rather than throwing on a shape it cannot render', () => {
    const q = questionsFor(z.object({ a: z.union([z.string(), z.number()]) }))[0]
    expect(q?.ask).toBe('opaque')
  })

  it('says so rather than throwing on something that is not a schema', () => {
    expect(questionsFor(null)[0]?.ask).toBe('opaque')
  })
})

describe('placing an answer at its path', () => {
  it('places a shallow one', () => {
    expect(answerAt({}, 'zone', 'UTC')).toEqual({ zone: 'UTC' })
  })

  it('makes the objects on the way', () => {
    expect(answerAt({}, 'agent.name', 'x')).toEqual({ agent: { name: 'x' } })
  })

  it('keeps what a nested object already held', () => {
    expect(answerAt({ agent: { name: 'x' } }, 'agent.repo', '/r')).toEqual({
      agent: { name: 'x', repo: '/r' },
    })
  })

  it('does not edit the object it was handed', () => {
    const before = { agent: { name: 'x' } }
    answerAt(before, 'agent.repo', '/r')
    expect(before).toEqual({ agent: { name: 'x' } })
  })

  it('ignores an empty path rather than making a blank key', () => {
    expect(answerAt({ a: 1 }, '', 'x')).toEqual({ a: 1 })
  })
})
