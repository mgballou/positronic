import { describe, expect, it, vi } from 'vitest'

import { dueMergeCycle } from '../src/main.js'
import type { MergeSchedule } from '../src/main.js'
import type { HostedReader, MergeCycleStore } from '../src/merge-cycle.js'

const finishedRow = {
  queue: [{ id: 'a', cwd: '/repo', brief: 'b', preconditions: [] }],
  sentinels: [{ task: 'a' }], started: ['a'], stopped: null,
}

function setup() {
  const hosted: HostedReader = {
    repoFor: vi.fn(async () => ({ repo: 'o/r', defaultBranch: 'main' })),
    pullRequest: vi.fn(async () => ({
      number: 1, state: 'OPEN' as const, headSha: 'a'.repeat(40), baseBranch: 'main', check: 'passed' as const, review: 'fresh' as const,
    })),
    behindBy: vi.fn(async () => 0),
  }
  const journal = vi.fn(async () => undefined)
  const store: MergeCycleStore = {
    branches: async () => ({}), recordBranch: async () => undefined, stopped: async () => [], recordStops: async () => undefined, journal,
  }
  const run = vi.fn()
  const schedule: MergeSchedule = { store, lastAt: undefined, halted: false }
  const input = {
    clock: () => 1_000_000,
    config: { merge: { 'o/r': 'on-green' as const } } as never,
    mergeCycle: { hosted, branchOf: async () => 'row/a', run, intervalMs: 1_000 },
  }
  return { hosted, journal, run, schedule, input }
}

describe('the daemon merge schedule', () => {
  it('merges a ready row when nothing has halted it', async () => {
    const { schedule, input, run } = setup()

    await dueMergeCycle(schedule, () => finishedRow as never, input, () => false)

    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reads nothing and merges nothing once merging is halted', async () => {
    const { schedule, input, run, hosted } = setup()
    schedule.halted = true

    await dueMergeCycle(schedule, () => finishedRow as never, input, () => schedule.halted)

    expect(hosted.repoFor).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('merges nothing when the run has stopped', async () => {
    const { schedule, input, run } = setup()

    await dueMergeCycle(schedule, () => ({ ...finishedRow, stopped: { at: 1 } }) as never, input, () => false)

    expect(run).not.toHaveBeenCalled()
  })

  it('merges nothing when the run stops while the cycle is reading', async () => {
    const { schedule, input, run, hosted } = setup()
    let stopped: object | null = null
    input.mergeCycle.hosted = { ...hosted, pullRequest: async () => {
      stopped = { at: 1 }
      return { number: 1, state: 'OPEN' as const, headSha: 'a'.repeat(40), baseBranch: 'main', check: 'passed' as const, review: 'fresh' as const }
    } }

    await dueMergeCycle(schedule, () => ({ ...finishedRow, stopped }) as never, input, () => false)

    expect(run).not.toHaveBeenCalled()
  })

  it('runs a cycle at most once per interval', async () => {
    const { schedule, input } = setup()

    await dueMergeCycle(schedule, () => finishedRow as never, input, () => false)

    expect(await dueMergeCycle(schedule, () => finishedRow as never, input, () => false)).toEqual({ skipped: 'not-due' })
  })

  it('journals why a row could not be read', async () => {
    const { schedule, input, journal } = setup()
    input.mergeCycle.branchOf = async () => '42'

    await dueMergeCycle(schedule, () => finishedRow as never, input, () => false)

    expect(journal).toHaveBeenCalledWith(expect.objectContaining({
      unread: [{ row: 'a', why: expect.stringContaining('pull request number') }],
    }))
  })
})
