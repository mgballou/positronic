import { execFile as callbackExecFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runFanOut } from '../../deciding/src/index.js'
import type { Assignment, MergeOutcome, WorkResult } from '../../deciding/src/index.js'
import { independentItems } from '../../deciding/test/fixtures/fan-out/independent-items.js'
import { dispatchFanOut, integrationLanePool } from '../src/index.js'
import { verifyAndMergeResults } from '../src/fan-out-verify.js'
import type { FanOutVerifyCandidate } from '../src/fan-out-verify.js'

const execFile = promisify(callbackExecFile)

// Each test runs git a dozen times or more. On a loaded machine one git call took 4 s
// (load average 37, 31 Oct 2026), far past Vitest's 5 s test and 10 s hook defaults.
const GIT_TEST_TIMEOUT_MS = 180_000

describe('verifyAndMergeResults', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  let root = ''

  beforeEach(async () => {
    root = await initRepository()
  }, GIT_TEST_TIMEOUT_MS)

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('records passing checks and merges two branches', async () => {
    await branchWithFile(root, 'first-branch', 'first.txt', 'first\n')
    await branchWithFile(root, 'second-branch', 'second.txt', 'second\n')

    const { checks, merges } = await verifyAndMergeResults(root, 'target', [
      { id: 'first', branch: 'first-branch', paths: ['first.txt'], checkPassed: true },
      { id: 'second', branch: 'second-branch', paths: ['second.txt'], checkPassed: true },
    ], 'test -f first.txt -o -f second.txt')

    expect(checks.map(({ id, branch }) => `${id}@${branch}`)).toEqual([
      'first@first-branch', 'first@target', 'second@second-branch', 'second@target',
    ])
    expect(checks.every(({ exitCode, passed }) => exitCode === 0 && passed)).toBe(true)
    expect(merges.map(({ status }) => status)).toEqual(['merged', 'merged'])
    expect(await git(root, ['show', 'target:first.txt'])).toBe('first')
    expect(await git(root, ['show', 'target:second.txt'])).toBe('second')
  })

  it('undoes and holds a merge that breaks the target though each branch passes alone', async () => {
    await branchWithFile(root, 'first-branch', 'docs/first.md', 'first\n')
    await branchWithFile(root, 'second-branch', 'docs/second.md', 'second\n')

    const { checks, merges } = await verifyAndMergeResults(root, 'target', [
      { id: 'first', branch: 'first-branch', paths: ['docs/first.md'], checkPassed: true },
      { id: 'second', branch: 'second-branch', paths: ['docs/second.md'], checkPassed: true },
    ], 'test "$(ls docs | wc -l)" -lt 2')

    expect(checks.map(({ branch, passed }) => [branch, passed])).toEqual([
      ['first-branch', true], ['target', true], ['second-branch', true], ['target', false],
    ])
    expect(merges[1]).toMatchObject({ id: 'second', status: 'held', reason: expect.stringContaining('merged target') })
    expect(await git(root, ['show', 'target:docs/first.md'])).toBe('first')
    await expect(git(root, ['show', 'target:docs/second.md'])).rejects.toThrow()
    expect(await git(root, ['status', '--porcelain'])).toBe('')
  })

  it('holds a failed command with its exit code and output tail', async () => {
    await branchWithFile(root, 'failed-branch', 'failed.txt', 'failed\n')
    const before = await git(root, ['rev-parse', 'target'])

    const { checks, merges } = await verifyAndMergeResults(root, 'target', [
      { id: 'failed', branch: 'failed-branch', paths: ['failed.txt'], checkPassed: true },
    ], 'echo check-output; exit 7')

    expect(checks[0]).toMatchObject({ id: 'failed', branch: 'failed-branch', exitCode: 7, outputTail: 'check-output', passed: false })
    expect(merges[0]).toMatchObject({ status: 'held', reason: expect.stringContaining('7') })
    expect(await git(root, ['rev-parse', 'target'])).toBe(before)
  })

  it('holds a timed out command and removes its temporary worktree', async () => {
    await branchWithFile(root, 'slow-branch', 'slow.txt', 'slow\n')
    const marker = join(root, 'ran-check')
    const { checks, merges } = await verifyAndMergeResults(root, 'target', [
      { id: 'slow', branch: 'slow-branch', paths: ['slow.txt'], checkPassed: true },
    ], `touch '${marker}'; echo started; sleep 30`, { timeoutMs: 10_000, tempDirectory: root })

    expect(checks[0]).toMatchObject({ id: 'slow', branch: 'slow-branch', passed: false })
    expect(checks[0]?.reason).toContain('timed out')
    expect(merges[0]?.status).toBe('held')
    expect(await readFile(marker, 'utf8')).toBe('')
    const worktrees = await git(root, ['worktree', 'list', '--porcelain'])
    expect(worktrees.split('worktree ').slice(2)).toEqual([])
  })

  it('holds a rubric-failed result without running the command', async () => {
    await branchWithFile(root, 'rubric-branch', 'rubric.txt', 'rubric\n')
    const marker = join(root, 'should-not-run')
    const { checks, merges } = await verifyAndMergeResults(root, 'target', [
      { id: 'rubric', branch: 'rubric-branch', paths: ['rubric.txt'], checkPassed: false, reason: 'failed its check: rubric' },
    ], `touch '${marker}'`, { tempDirectory: root })

    expect(checks[0]).toMatchObject({ passed: false, reason: 'failed its check: rubric' })
    expect(merges[0]).toMatchObject({ status: 'held', reason: 'failed its check: rubric' })
    await expect(readFile(marker, 'utf8')).rejects.toThrow()
  })
})

describe('fan-out from dispatch through the branch check to the merge', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  let root = ''

  beforeEach(async () => {
    root = await initRepository()
  }, GIT_TEST_TIMEOUT_MS)

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('carries each result branch from runFanOut to the merge and holds what git shows out of bounds', async () => {
    const items = [
      { id: 'first', paths: ['docs/first.md'], input: 'First' },
      { id: 'stray', paths: ['docs/stray.md'], input: 'Stray' },
      { id: 'empty', paths: ['docs/empty.md'], input: '' },
    ]
    // The stray run also rewrites base.txt but reports only its own path, so the rubric passes it.
    const commitAssignment = async (assignment: Assignment<string>): Promise<WorkResult<string>> => {
      const branch = `fan-out/${assignment.itemId}`
      const extra = assignment.itemId === 'stray' ? { 'base.txt': 'rewritten\n' } : {}
      await branchWithFile(root, branch, assignment.paths[0] ?? '', `${assignment.input}\n`, extra)
      return { assignmentId: assignment.assignmentId, paths: assignment.paths, value: assignment.input, branch }
    }
    // Runs share one repository, so they take turns at the working tree.
    let previous: Promise<unknown> = Promise.resolve()
    const run = (assignment: Assignment<string>): Promise<WorkResult<string>> => {
      const next = previous.then(() => commitAssignment(assignment))
      previous = next
      return next
    }

    const outcome = await runFanOut(items, [{ name: 'has-summary', check: ({ value }) => value.length > 0 }], run)
    const { checks, merges } = await verifyAndMergeResults(root, 'target', candidatesOf(outcome), 'test -d docs')

    expect(checks.map(({ id, branch, passed, reason }) => ({ id, branch, passed, reason }))).toEqual([
      { id: 'first', branch: 'fan-out/first', passed: true, reason: undefined },
      { id: 'first', branch: 'target', passed: true, reason: undefined },
      { id: 'stray', branch: 'fan-out/stray', passed: false, reason: 'changed files outside its assignment paths' },
      { id: 'empty', branch: 'fan-out/empty', passed: false, reason: 'failed its check: has-summary' },
    ])
    expect(checks[2]?.outsidePaths).toEqual(['base.txt'])
    expect(merges.map(({ id, branch, status }) => ({ id, branch, status }))).toEqual([
      { id: 'first', branch: 'fan-out/first', status: 'merged' },
      { id: 'stray', branch: 'fan-out/stray', status: 'held' },
      { id: 'empty', branch: 'fan-out/empty', status: 'held' },
    ])
    expect(await git(root, ['show', 'target:docs/first.md'])).toBe('First')
    expect(await git(root, ['show', 'target:base.txt'])).toBe('base')
  })
})

const candidatesOf = (outcome: MergeOutcome<string>): FanOutVerifyCandidate[] => [
  ...outcome.verified.map(({ assignment, result }) => ({
    id: assignment.assignmentId, branch: result.branch ?? '', paths: assignment.paths, checkPassed: true,
  })),
  ...outcome.held.map(({ result: { assignment, result }, reason }) => ({
    id: assignment.assignmentId, branch: result.branch ?? '', paths: assignment.paths, checkPassed: false, reason,
  })),
]

const dispatchBoundedFixture = async (root: string) => {
  const branches: Readonly<Record<string, string | undefined>> = {
    'summarize-a': 'fan-out/summarize-a',
    'summarize-b': 'fan-out/summarize-b',
    'summarize-c': 'fan-out/summarize-c',
  }
  const branchFor = (itemId: string): string => {
    const branch = branches[itemId]
    if (branch === undefined) throw new Error(`No result branch for ${itemId}`)
    return branch
  }
  await branchWithFile(root, branchFor('summarize-a'), 'docs/a.md', 'Summary A\n')
  await branchWithFile(root, branchFor('summarize-b'), 'docs/b.md', 'Empty result\n')
  await branchWithFile(root, branchFor('summarize-c'), 'docs/c.md', 'Conflicting report\n')

  return dispatchFanOut<string, string>({
    items: independentItems,
    rubric: [{ name: 'has-summary', check: ({ value }) => value.length > 0 }],
    pool: integrationLanePool('night', null),
    record: {
      repo: root,
      harness: 'test',
      integrationLane: 'night',
      model: { requested: null, resolved: 'test-model', resolution: 'configured' },
      createdAt: '2026-10-10T01:00:00-04:00',
    },
    adapter: {
      run: async (_record, assignment) => ({
        assignmentId: assignment.assignmentId,
        paths: assignment.assignmentId === 'summarize-c' ? ['docs/a.md'] : assignment.paths,
        value: assignment.assignmentId === 'summarize-b' ? '' : `Summary ${assignment.input}`,
        branch: branchFor(assignment.itemId),
      }),
    },
  })
}

describe('joined fan-out dispatch and checked merge', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  let root = ''

  beforeEach(async () => {
    root = await initRepository()
  }, GIT_TEST_TIMEOUT_MS)

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('records bounded assignments and checks, then holds failed and conflicting results', async () => {
    const dispatched = await dispatchBoundedFixture(root)
    expect(dispatched.pool.records.map(({ id, state }) => [id, state])).toEqual([
      ['fan-out-summarize-a', 'queued'],
      ['fan-out-summarize-b', 'queued'],
      ['fan-out-summarize-c', 'queued'],
    ])
    expect(dispatched.outcome.verified.map(({ assignment }) => [assignment.itemId, assignment.paths])).toEqual([
      ['summarize-a', ['docs/a.md']],
    ])
    expect(dispatched.outcome.held.map(({ result, reason }) => [
      result.assignment.itemId,
      reason,
      result.check.criteria,
    ])).toEqual([
      ['summarize-b', 'failed its check: has-summary', [
        { name: 'assignment-id-matches', passed: true },
        { name: 'paths-within-assignment', passed: true },
        { name: 'has-summary', passed: false },
      ]],
      ['summarize-c', 'conflicts with summarize-a on docs/a.md', [
        { name: 'assignment-id-matches', passed: true },
        { name: 'paths-within-assignment', passed: false },
        { name: 'has-summary', passed: true },
      ]],
    ])

    const { checks, merges } = await verifyAndMergeResults(
      root, 'target', candidatesOf(dispatched.outcome), 'test -f docs/a.md',
    )
    expect(checks.map(({ id, exitCode, passed, reason }) => [id, exitCode, passed, reason])).toEqual([
      ['summarize-a', 0, true, undefined],
      ['summarize-a', 0, true, undefined],
      ['summarize-b', null, false, 'failed its check: has-summary'],
      ['summarize-c', null, false, 'conflicts with summarize-a on docs/a.md'],
    ])
    expect(merges.map(({ id, status }) => [id, status])).toEqual([
      ['summarize-a', 'merged'],
      ['summarize-b', 'held'],
      ['summarize-c', 'held'],
    ])
    expect(await git(root, ['show', 'target:docs/a.md'])).toBe('Summary A')
    await expect(git(root, ['show', 'target:docs/b.md'])).rejects.toThrow()
    await expect(git(root, ['show', 'target:docs/c.md'])).rejects.toThrow()
  })
})

const initRepository = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-fan-out-verify-'))
  await git(root, ['init', '-b', 'target'])
  await git(root, ['config', 'user.name', 'Positronic Test'])
  await git(root, ['config', 'user.email', 'positronic-test@example.invalid'])
  await writeFile(join(root, 'base.txt'), 'base\n')
  await git(root, ['add', 'base.txt'])
  await git(root, ['commit', '-m', 'base'])
  return root
}

const git = async (cwd: string, args: readonly string[]): Promise<string> => {
  const { stdout } = await execFile('git', ['-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' })
  return stdout.trimEnd()
}

const branchWithFile = async (
  root: string,
  branch: string,
  path: string,
  contents: string,
  others: Readonly<Record<string, string>> = {},
): Promise<void> => {
  await git(root, ['switch', '--create', branch, 'target'])
  const files = { [path]: contents, ...others }
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), text)
  }
  await git(root, ['add', ...Object.keys(files)])
  await git(root, ['commit', '-m', branch])
  await git(root, ['switch', 'target'])
}
