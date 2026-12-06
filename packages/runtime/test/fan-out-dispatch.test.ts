import type { WorkRecord } from '@positronic/records'
import { describe, expect, it } from 'vitest'

import { dispatchFanOut, integrationLanePool } from '../src/index.js'

const independentItems = [
  { id: 'summarize-a', paths: ['docs/a.md'], input: 'A' },
  { id: 'summarize-b', paths: ['docs/b.md'], input: 'B' },
  { id: 'summarize-c', paths: ['docs/c.md'], input: 'C' },
] as const
const rubric = [{ name: 'has-summary', check: (result: { value: string }) => result.value.length > 0 }] as const

describe('dispatchFanOut', () => {
  it('admits one work record per assignment and returns recorded checks with each result branch', async () => {
    const adapterRecords: WorkRecord[] = []
    const dispatched = await dispatchFanOut({
      items: independentItems,
      rubric,
      pool: integrationLanePool('night', null),
      record: {
        repo: '/tmp/positronic',
        harness: 'stub',
        integrationLane: 'night',
        model: { requested: null, resolved: 'test-model', resolution: 'configured' },
        createdAt: '2026-10-10T01:00:00-04:00',
      },
      adapter: {
        run: async (record, assignment) => {
          adapterRecords.push(record)
          const paths = assignment.assignmentId === 'summarize-c' ? ['docs/a.md'] : assignment.paths
          const value = assignment.assignmentId === 'summarize-b' ? '' : `Summary ${assignment.input}`
          return { assignmentId: assignment.assignmentId, paths, value, branch: `fan-out/${assignment.itemId}` }
        },
      },
    })

    expect(dispatched.pool.records).toHaveLength(3)
    expect(adapterRecords.map(({ id }) => id)).toEqual([
      'fan-out-summarize-a',
      'fan-out-summarize-b',
      'fan-out-summarize-c',
    ])
    expect(dispatched.outcome.verified.map(({ assignment }) => assignment.itemId)).toEqual([
      'summarize-a',
    ])
    expect(dispatched.outcome.held.map(({ reason }) => reason)).toEqual([
      'failed its check: has-summary',
      'conflicts with summarize-a on docs/a.md',
    ])
    expect([
      ...dispatched.outcome.verified,
      ...dispatched.outcome.held.map(({ result }) => result),
    ].every(({ check }) => check.criteria.length === 3)).toBe(true)
    expect([
      ...dispatched.outcome.verified,
      ...dispatched.outcome.held.map(({ result }) => result),
    ].map(({ result }) => result.branch)).toEqual(['fan-out/summarize-a', 'fan-out/summarize-b', 'fan-out/summarize-c'])
  })
})
