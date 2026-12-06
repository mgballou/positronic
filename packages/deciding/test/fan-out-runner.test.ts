import { describe, expect, it } from 'vitest'

import { runFanOut } from '../src/index.js'
import type { WorkItem } from '../src/fan-out.js'

describe('runFanOut', () => {
  it('assigns bounded independent work and returns checked results for merge', async () => {
    const items: readonly WorkItem<{ readonly summary: string }>[] = [
      { id: 'first', paths: ['docs/first.md'], input: { summary: 'First' } },
      { id: 'second', paths: ['docs/second.md'], input: { summary: '' } },
    ]
    const seen: { readonly id: string; readonly paths: readonly string[] }[] = []

    const outcome = await runFanOut<{ readonly summary: string }, { readonly summary: string }>(items, [{
      name: 'has-summary',
      check: ({ value }) => value.summary.length > 0,
    }], async (assignment) => {
      seen.push({ id: assignment.itemId, paths: assignment.paths })
      return {
        assignmentId: assignment.assignmentId,
        paths: assignment.paths,
        value: assignment.input,
      }
    })

    expect(seen).toEqual([
      { id: 'first', paths: ['docs/first.md'] },
      { id: 'second', paths: ['docs/second.md'] },
    ])
    expect(outcome.verified.map(({ assignment }) => assignment.itemId)).toEqual(['first'])
    expect(outcome.held.map(({ reason }) => reason)).toEqual(['failed its check: has-summary'])
    expect(outcome.held[0]?.result.check.criteria).toEqual([
      { name: 'assignment-id-matches', passed: true },
      { name: 'paths-within-assignment', passed: true },
      { name: 'has-summary', passed: false },
    ])
  })

  it('carries the branch each run names into the outcome', async () => {
    const items: readonly WorkItem<string>[] = [
      { id: 'first', paths: ['docs/first.md'], input: 'First' },
      { id: 'second', paths: ['docs/second.md'], input: '' },
    ]

    const outcome = await runFanOut<string, string>(items, [{
      name: 'has-summary',
      check: ({ value }) => value.length > 0,
    }], (assignment) => ({
      assignmentId: assignment.assignmentId,
      paths: assignment.paths,
      value: assignment.input,
      branch: `fan-out/${assignment.itemId}`,
    }))

    expect(outcome.verified.map(({ result }) => result.branch)).toEqual(['fan-out/first'])
    expect(outcome.held.map(({ result }) => result.result.branch)).toEqual(['fan-out/second'])
  })
})
