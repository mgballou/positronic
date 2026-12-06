import { describe, expect, it, vi } from 'vitest'

import { completeLaneMergeCycle, resumeAfterRepair, reviewStateOf } from '../src/lane-merge-cycle.js'
import type { RepairQueueRow } from '../src/lane-merge-cycle.js'
import type { MergeCommandRunner } from '../src/merge-actions.js'
import type { MergeRuleQueueRow, RowCheck } from '../src/merge-rules.js'

const repo = 'owner/target'
const passing = { phase: 'row' as const, result: 'passed' as const }
const row = (id: string, after: string[] = [], check: RowCheck = passing): MergeRuleQueueRow => ({
  id,
  branch: id,
  after,
  check,
})
const effects = () => ({
  recordStops: vi.fn(async () => undefined),
  queueRepair: vi.fn<(repair: RepairQueueRow) => Promise<void>>(async () => undefined),
  run: vi.fn(async () => undefined) as MergeCommandRunner,
})

describe('lane merge completion replays', () => {
  it('merges a passing row when on-green is configured', async () => {
    const io = effects()

    const result = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'on-green' },
      baseBranch: 'main',
      rows: [row('task-a')],
      ...io,
    })

    expect(io.run).toHaveBeenCalledWith('gh', ['pr', 'merge', 'task-a', '--repo', repo, '--merge'])
    expect(result.actions.completed).toEqual(['task-a'])
    expect(io.queueRepair).not.toHaveBeenCalled()
    expect(io.recordStops).not.toHaveBeenCalled()
  })

  it('waits for review without merging when after-review is configured', async () => {
    const io = effects()

    const result = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'after-review' },
      baseBranch: 'main',
      rows: [row('task-a')],
      ...io,
    })

    expect(io.run).not.toHaveBeenCalled()
    expect(result.actions.waitingForReview).toEqual(['task-a'])
  })

  it('leaves merge disabled when no setting is configured', async () => {
    const io = effects()

    const result = await completeLaneMergeCycle({
      repo,
      baseBranch: 'main',
      rows: [row('task-a')],
      ...io,
    })

    expect(io.run).not.toHaveBeenCalled()
    expect(result.decision.rows[0]?.action).toBe('none')
  })

  it('merges in one repo and waits in another under the same merge block', async () => {
    const merge = { 'owner/merged': 'on-green', 'owner/reviewed': 'after-review' } as const
    const merged = effects()
    const reviewed = effects()

    await completeLaneMergeCycle({ repo: 'owner/merged', merge, baseBranch: 'main', rows: [row('task-a')], ...merged })
    const waiting = await completeLaneMergeCycle({
      repo: 'owner/reviewed',
      merge,
      baseBranch: 'main',
      rows: [row('task-b')],
      ...reviewed,
    })

    expect(merged.run).toHaveBeenCalledWith('gh', ['pr', 'merge', 'task-a', '--repo', 'owner/merged', '--merge'])
    expect(reviewed.run).not.toHaveBeenCalled()
    expect(waiting.actions.waitingForReview).toEqual(['task-b'])
  })
})

describe('lane merge failure replays', () => {
  it('stops a failed row and all of its dependents without merging them', async () => {
    const io = effects()
    const result = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'on-green' },
      baseBranch: 'main',
      rows: [
        row('task-a', [], { phase: 'row', result: 'failed' }),
        row('task-b', ['task-a']),
        row('task-c', ['task-b']),
        row('independent'),
      ],
      ...io,
    })

    expect(io.recordStops).toHaveBeenCalledWith(['task-a', 'task-b', 'task-c'])
    expect(result.actions.completed).toEqual(['independent'])
    expect(io.run).toHaveBeenCalledTimes(1)
    expect(io.run).toHaveBeenCalledWith('gh', ['pr', 'merge', 'independent', '--repo', repo, '--merge'])
  })

  it('records stops, then queues the repair with the replacement dependencies, and opens no PR yet', async () => {
    const events: string[] = []
    const result = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'on-green' },
      baseBranch: 'main',
      rows: [
        row('task-a', [], { phase: 'baseline', result: 'failed' }),
        row('task-b', ['task-a']),
        row('task-c', ['task-b']),
        row('independent'),
      ],
      recordStops: async (stopped) => {
        events.push(`stop:${stopped.join(',')}`)
      },
      queueRepair: async (repair) => {
        events.push(`queue:${repair.id}:${repair.branch}:${repair.baseBranch}`)
        for (const rechained of repair.rechain) {
          events.push(`after:${rechained.id}:${rechained.after.join(',')}`)
        }
      },
      run: async (_command, args) => {
        events.push(`command:${args.join(' ')}`)
      },
    })

    expect(events).toEqual([
      'stop:task-a,task-b,task-c',
      'queue:repair-task-a:repair/task-a:main',
      'after:task-a:repair-task-a',
      'after:task-b:task-a',
      'after:task-c:task-b',
      `command:pr merge independent --repo ${repo} --merge`,
    ])
    expect(result.decision.stoppedRows).toEqual(['task-a', 'task-b', 'task-c'])
  })

  it('returns the merges done when a later merge is refused', async () => {
    const io = effects()
    const result = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'on-green' },
      baseBranch: 'main',
      rows: [row('task-a'), row('task-b')],
      ...io,
      run: async (_command, args) => {
        if (args.includes('task-b')) throw new Error('merge conflict')
      },
    })

    expect(result.actions).toMatchObject({
      completed: ['task-a'],
      refused: { id: 'task-b', reason: 'merge conflict' },
      unattempted: [],
    })
  })
})

describe('resuming after a repair', () => {
  const rechain = [
    { id: 'task-a', branch: 'task-a', after: ['repair-task-a'], prBase: 'repair/task-a' },
    { id: 'task-b', branch: 'task-b', after: ['task-a'], prBase: 'task-a' },
  ]

  it.each([
    ['pending', 'repair-pending'],
    ['failed', 'repair-failed'],
  ] as const)('touches nothing while the repair is %s', async (repairCheck, status) => {
    const prepareBranch = vi.fn(async () => undefined)
    const run = vi.fn(async () => undefined)

    const result = await resumeAfterRepair({ repo, repairCheck, rechain, prepareBranch, run })

    expect(result).toEqual({ status })
    expect(prepareBranch).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('prepares each row\'s own branch and opens its stacked PR once the repair passes', async () => {
    const prepared: string[] = []
    const run = vi.fn(async () => undefined)

    const result = await resumeAfterRepair({
      repo,
      repairCheck: 'passed',
      rechain,
      prepareBranch: async (rechained) => {
        prepared.push(`${rechained.branch}<-${rechained.prBase}`)
      },
      run,
    })

    expect(prepared).toEqual(['task-a<-repair/task-a', 'task-b<-task-a'])
    expect(run.mock.calls).toEqual([
      ['gh', ['pr', 'create', '--repo', repo, '--head', 'task-a', '--base', 'repair/task-a', '--fill']],
      ['gh', ['pr', 'create', '--repo', repo, '--head', 'task-b', '--base', 'task-a', '--fill']],
    ])
    expect(result).toEqual({ status: 'resumed', completed: ['task-a', 'task-b'], refused: null, unattempted: [] })
  })

  it('opens only the PRs a previous attempt did not', async () => {
    const run = vi.fn(async () => undefined)

    await resumeAfterRepair({
      repo,
      repairCheck: 'passed',
      rechain,
      prepareBranch: async () => undefined,
      run,
      alreadyCompleted: ['task-a'],
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith('gh', ['pr', 'create', '--repo', repo, '--head', 'task-b', '--base', 'task-a', '--fill'])
  })
})

describe('repo-owner review comment convention and merge cycle', () => {
  const headSha = 'c0ffee'.repeat(6) + '0123'

  it('authorizes a merge when a fresh repo-owner review comment is accepted', async () => {
    const io = effects()
    const review = reviewStateOf([], [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${headSha}` }], headSha)
    expect(review).toBe('fresh')

    const result = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'after-review' },
      baseBranch: 'main',
      rows: [{ ...row('task-a'), review, headSha }],
      ...io,
    })

    expect(io.run).toHaveBeenCalledWith('gh', ['pr', 'merge', 'task-a', '--repo', repo, '--merge', '--match-head-commit', headSha])
    expect(result.actions.completed).toEqual(['task-a'])
    expect(result.actions.waitingForReview).toEqual([])
  })

  it('refuses to merge when review evidence is from a non-owner', async () => {
    for (const authorAssociation of ['MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE', undefined]) {
      const io = effects()
      const commentReview = reviewStateOf([], [{ authorAssociation, body: `Positronic review: clean ${headSha}` }], headSha)
      expect(commentReview).toBe('absent')

      const commentResult = await completeLaneMergeCycle({
        repo,
        merge: { [repo]: 'after-review' },
        baseBranch: 'main',
        rows: [{ ...row('task-a'), review: commentReview, headSha }],
        ...io,
      })
      expect(io.run).not.toHaveBeenCalled()
      expect(commentResult.actions.waitingForReview).toEqual(['task-a'])
      expect(commentResult.actions.completed).toEqual([])

      const approvalReview = reviewStateOf([{ authorAssociation, state: 'APPROVED', commit: { oid: headSha } }], [], headSha)
      expect(approvalReview).toBe('absent')

      const approvalResult = await completeLaneMergeCycle({
        repo,
        merge: { [repo]: 'after-review' },
        baseBranch: 'main',
        rows: [{ ...row('task-a'), review: approvalReview, headSha }],
        ...io,
      })
      expect(io.run).not.toHaveBeenCalled()
      expect(approvalResult.actions.waitingForReview).toEqual(['task-a'])
      expect(approvalResult.actions.completed).toEqual([])
    }
  })
})

describe('review evidence staleness and comment validation', () => {
  const headSha = 'c0ffee'.repeat(6) + '0123'
  const olderSha = 'decade'.repeat(6) + '89ab'

  it('refuses to merge when review evidence is stale or absent', async () => {
    const ioStale = effects()
    const staleReview = reviewStateOf([], [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${olderSha}` }], headSha)
    expect(staleReview).toBe('stale')

    const staleResult = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'after-review' },
      baseBranch: 'main',
      rows: [{ ...row('task-a'), review: staleReview, headSha }],
      ...ioStale,
    })
    expect(ioStale.run).not.toHaveBeenCalled()
    expect(staleResult.actions.waitingForReview).toEqual(['task-a'])

    const ioAbsent = effects()
    const absentReview = reviewStateOf([], [], headSha)
    expect(absentReview).toBe('absent')

    const absentResult = await completeLaneMergeCycle({
      repo,
      merge: { [repo]: 'after-review' },
      baseBranch: 'main',
      rows: [{ ...row('task-a'), review: absentReview, headSha }],
      ...ioAbsent,
    })
    expect(ioAbsent.run).not.toHaveBeenCalled()
    expect(absentResult.actions.waitingForReview).toEqual(['task-a'])
  })

  it('accepts multi-line owner comments and case-insensitive hex SHAs', async () => {
    const multiLine = [
      'Independent audit notes: pass.',
      `Positronic review: clean ${headSha.toUpperCase()}`,
      'Ready to land.',
    ].join('\n')
    const review = reviewStateOf([], [{ authorAssociation: 'OWNER', body: multiLine }], headSha)
    expect(review).toBe('fresh')
  })

  it('ignores malformed review comments from the owner', async () => {
    for (const body of [
      'Positronic review: clean',
      `Positronic review: clean ${headSha.slice(0, 39)}`,
      `Positronic review: approved ${headSha}`,
      `Review: clean ${headSha}`,
    ]) {
      expect(reviewStateOf([], [{ authorAssociation: 'OWNER', body }], headSha)).toBe('absent')
    }
  })
})
