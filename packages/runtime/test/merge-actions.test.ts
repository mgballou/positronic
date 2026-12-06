import { describe, expect, it, vi } from 'vitest'

import { runMergeActions, runRechainActions } from '../src/merge-actions.js'
import type { MergeCommandRunner } from '../src/merge-actions.js'
import { decideMergeRules } from '../src/merge-rules.js'

const repo = 'owner/target'
const passing = { phase: 'row' as const, result: 'passed' as const }
const onGreen = { [repo]: 'on-green' } as const

/** A runner that refuses any command naming one of `refused`. */
const refusing = (...refused: string[]): MergeCommandRunner =>
  vi.fn(async (_command: string, args: readonly string[]) => {
    const hit = refused.find((branch) => args.includes(branch))
    if (hit) throw new Error(`merge conflict on ${hit}`)
  })

describe('merge actions', () => {
  it('merges green rows when on-green is configured', async () => {
    const run = vi.fn(async () => undefined)
    const decision = decideMergeRules({
      repo,
      merge: onGreen,
      baseBranch: 'main',
      rows: [{ id: 'task-a', branch: 'task-a', after: [], check: passing }],
    })

    const result = await runMergeActions(decision, run)

    expect(run).toHaveBeenCalledWith('gh', ['pr', 'merge', 'task-a', '--repo', repo, '--merge'])
    expect(result).toEqual({
      repairSignal: null,
      completed: ['task-a'],
      refused: null,
      unattempted: [],
      waitingForReview: [],
    })
  })

  it('names the reviewed head so a later push cancels the merge', async () => {
    const run = vi.fn(async () => undefined)
    const head = 'b'.repeat(40)
    const decision = decideMergeRules({
      repo,
      merge: onGreen,
      baseBranch: 'main',
      rows: [{ id: 'task-a', branch: 'task-a', after: [], check: passing, headSha: head }],
    })

    await runMergeActions(decision, run)

    expect(run).toHaveBeenCalledWith('gh', ['pr', 'merge', 'task-a', '--repo', repo, '--merge', '--match-head-commit', head])
  })

  it('waits for review without running a merge command', async () => {
    const run = vi.fn(async () => undefined)
    const decision = decideMergeRules({
      repo,
      merge: { [repo]: 'after-review' },
      baseBranch: 'main',
      rows: [{ id: 'task-a', branch: 'task-a', after: [], check: passing }],
    })

    const result = await runMergeActions(decision, run)

    expect(run).not.toHaveBeenCalled()
    expect(result.waitingForReview).toEqual(['task-a'])
    expect(result.completed).toEqual([])
  })

  it('leaves merge disabled when no setting is configured', async () => {
    const run = vi.fn(async () => undefined)
    const decision = decideMergeRules({
      repo,
      baseBranch: 'main',
      rows: [{ id: 'task-a', branch: 'task-a', after: [], check: passing }],
    })

    await runMergeActions(decision, run)

    expect(run).not.toHaveBeenCalled()
  })

  it('opens no PR for a re-chained row while its repair has not run', async () => {
    const run = vi.fn(async () => undefined)
    const decision = decideMergeRules({
      repo,
      merge: onGreen,
      baseBranch: 'main',
      rows: [{ id: 'task-a', branch: 'task-a', after: [], check: { phase: 'baseline', result: 'failed' } }],
    })

    const result = await runMergeActions(decision, run)

    expect(run).not.toHaveBeenCalled()
    expect(result.repairSignal).toEqual({ failedRowId: 'task-a', baseBranch: 'main' })
  })
})

describe('partial completion', () => {
  const decision = decideMergeRules({
    repo,
    merge: onGreen,
    baseBranch: 'main',
    rows: ['task-a', 'task-b', 'task-c'].map((id) => ({ id, branch: id, after: [], check: passing })),
  })

  it('reports the merges done, the one refused and the ones not attempted', async () => {
    const result = await runMergeActions(decision, refusing('task-b'))

    expect(result).toMatchObject({
      completed: ['task-a'],
      refused: { id: 'task-b', reason: 'merge conflict on task-b' },
      unattempted: ['task-c'],
    })
  })

  it('repeats no merge on a retry after partial success', async () => {
    const merged: string[] = []
    const run: MergeCommandRunner = async (_command, args) => {
      merged.push(args[2] ?? '')
    }

    const result = await runMergeActions(decision, run, ['task-a'])

    expect(merged).toEqual(['task-b', 'task-c'])
    expect(result.completed).toEqual(['task-a', 'task-b', 'task-c'])
    expect(result.refused).toBeNull()
  })
})

describe('re-chain actions', () => {
  const rechain = [
    { id: 'task-a', branch: 'task-a', after: ['repair-task-a'], prBase: 'repair/task-a' },
    { id: 'task-b', branch: 'task-b', after: ['task-a'], prBase: 'task-a' },
  ]

  it('prepares each row\'s own branch, then opens its separate stacked PR', async () => {
    const events: string[] = []
    const run = vi.fn(async (_command: string, args: readonly string[]) => {
      events.push(args.join(' '))
    })

    const result = await runRechainActions(repo, rechain, async (row) => {
      events.push(`prepare ${row.branch} from ${row.prBase}`)
    }, run)

    expect(events).toEqual([
      'prepare task-a from repair/task-a',
      `pr create --repo ${repo} --head task-a --base repair/task-a --fill`,
      'prepare task-b from task-a',
      `pr create --repo ${repo} --head task-b --base task-a --fill`,
    ])
    expect(result.completed).toEqual(['task-a', 'task-b'])
  })

  it('reports a later PR-creation refusal with the PRs already opened', async () => {
    const result = await runRechainActions(repo, rechain, async () => undefined, refusing('task-b'))

    expect(result).toMatchObject({
      completed: ['task-a'],
      refused: { id: 'task-b' },
      unattempted: [],
    })
  })
})
