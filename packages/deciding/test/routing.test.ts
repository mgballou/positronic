import { describe, expect, it } from 'vitest'

import { routeFor, stepUp, toResolutionRecord } from '../src/routing.js'
import { taskId } from '../src/primitives.js'
import table from '../src/routing-table.json' with { type: 'json' }

describe('release routing table', () => {
  it('resolves every listed work kind to its table entry', () => {
    for (const [workKind, entry] of Object.entries(table)) {
      const selection = routeFor({ workKind }, table)

      expect(selection).toMatchObject({
        family: entry.family,
        effort: entry.effort,
        chain: entry.chain,
        source: 'table',
      })
    }
  })

  it('uses and records an explicit row override', () => {
    const selection = routeFor(
      { workKind: 'lookup', override: { family: 'sonnet', effort: 'high' } },
      table,
    )

    expect(selection).toMatchObject({ family: 'sonnet', effort: 'high', source: 'override' })
    expect(toResolutionRecord(taskId('lookup-task'), 'lookup', selection)).toEqual({
      kind: 'routing.resolved',
      task: 'lookup-task',
      workKind: 'lookup',
      model: 'sonnet',
      effort: 'high',
      source: 'override',
    })
  })

  it('records a step-up selection', () => {
    const initial = routeFor({ workKind: 'lookup' }, table)
    const stepped = stepUp(initial, table)

    expect(stepped).toMatchObject({ family: 'sonnet', effort: 'medium', source: 'step-up' })
    expect(toResolutionRecord(taskId('lookup-task'), 'lookup', stepped)).toEqual({
      kind: 'routing.resolved',
      task: 'lookup-task',
      workKind: 'lookup',
      model: 'sonnet',
      effort: 'medium',
      source: 'step-up',
    })
  })

  it('refuses a step-up past the end of the chain', () => {
    const initial = routeFor({ workKind: 'review' }, table)

    expect(() => stepUp(initial, table)).toThrow(/no step-up remains/)
  })

  it('refuses Luna for visual work, including a row override', () => {
    expect(() =>
      routeFor({ workKind: 'visual', override: { family: 'gpt-6.1-luna', effort: 'high' } }, table),
    ).toThrow(/visual work cannot use gpt-6.1-luna: the routing table forbids luna/)
  })

  it('steps research up to Opus high, as proposal 014 §6 has it', () => {
    const stepped = stepUp(routeFor({ workKind: 'research' }, table), table)

    expect(stepped).toMatchObject({ family: 'opus', effort: 'high', source: 'step-up' })
  })

  it('refuses the Fable step-up of open-code until Fable is enabled', () => {
    const toOpusXhigh = stepUp(routeFor({ workKind: 'open-code' }, table), table)

    expect(toOpusXhigh).toMatchObject({ family: 'opus', effort: 'xhigh' })
    expect(() => stepUp(toOpusXhigh, table)).toThrow(/needs supervision\.fable\.enabled/)
    expect(() => stepUp(toOpusXhigh, table, { fableEnabled: false })).toThrow(/fable\.enabled/)
    expect(stepUp(toOpusXhigh, table, { fableEnabled: true })).toMatchObject({
      family: 'fable',
      effort: 'high',
      source: 'step-up',
    })
  })
})
