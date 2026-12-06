import { execFile as callbackExecFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { mergeVerifiedResults } from '../src/fan-out-merge.js'

const execFile = promisify(callbackExecFile)

// Each test runs git a dozen times or more. On a loaded machine one git call took 4 s
// (load average 37, 31 Oct 2026), far past Vitest's 5 s test and 10 s hook defaults.
const GIT_TEST_TIMEOUT_MS = 60_000

describe('mergeVerifiedResults', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-fan-out-merge-'))
    await git(root, ['init', '-b', 'target'])
    await git(root, ['config', 'user.name', 'Positronic Test'])
    await git(root, ['config', 'user.email', 'positronic-test@example.invalid'])
    await writeFile(join(root, 'base.txt'), 'base\n')
    await git(root, ['add', 'base.txt'])
    await git(root, ['commit', '-m', 'base'])
  }, GIT_TEST_TIMEOUT_MS)

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('merges two independent verified branches into the target', async () => {
    await branchWithFile(root, 'first-branch', 'first.txt', 'first\n')
    await branchWithFile(root, 'second-branch', 'second.txt', 'second\n')

    const outcome = await mergeVerifiedResults(root, 'target', [
      { id: 'first', branch: 'first-branch', paths: ['first.txt'], checkPassed: true },
      { id: 'second', branch: 'second-branch', paths: ['second.txt'], checkPassed: true },
    ])

    expect(outcome).toEqual([
      { id: 'first', branch: 'first-branch', status: 'merged' },
      { id: 'second', branch: 'second-branch', status: 'merged' },
    ])
    expect(await git(root, ['show', 'target:first.txt'])).toBe('first')
    expect(await git(root, ['show', 'target:second.txt'])).toBe('second')
  })

  it('holds an unverified branch out without merging it', async () => {
    await branchWithFile(root, 'failed-branch', 'failed.txt', 'failed\n')

    const outcome = await mergeVerifiedResults(root, 'target', [
      { id: 'failed', branch: 'failed-branch', paths: ['failed.txt'], checkPassed: false, reason: 'failed its check: rubric' },
    ])

    expect(outcome).toEqual([
      { id: 'failed', branch: 'failed-branch', status: 'held', reason: 'failed its check: rubric' },
    ])
    expect(await git(root, ['branch', '--contains', 'failed-branch', 'target']).catch(() => '')).toBe('')
    await expect(git(root, ['show', 'target:failed.txt'])).rejects.toThrow()
  })

  it('aborts a conflicting merge and leaves the target at its pre-merge head', async () => {
    await branchWithFile(root, 'first-branch', 'shared.txt', 'first version\n')
    await branchWithFile(root, 'conflicting-branch', 'shared.txt', 'conflicting version\n')
    await git(root, ['merge', '--no-edit', 'first-branch'])
    const beforeConflict = await git(root, ['rev-parse', 'target'])

    const outcome = await mergeVerifiedResults(root, 'target', [
      { id: 'conflict', branch: 'conflicting-branch', paths: ['shared.txt'], checkPassed: true },
    ])

    expect(outcome).toEqual([
      {
        id: 'conflict',
        branch: 'conflicting-branch',
        status: 'held',
        reason: 'merge conflict',
        conflictingPaths: ['shared.txt'],
      },
    ])
    expect(await git(root, ['rev-parse', 'target'])).toBe(beforeConflict)
    expect(await git(root, ['status', '--porcelain'])).toBe('')
  })

  it('reads what a branch changed from git and holds one that strays outside its paths', async () => {
    await branchWithFile(root, 'inside-branch', 'docs/inside.md', 'inside\n')
    await branchWithFile(root, 'stray-branch', 'docs/stray.md', 'stray\n', { 'base.txt': 'rewritten\n' })

    const outcome = await mergeVerifiedResults(root, 'target', [
      { id: 'stray', branch: 'stray-branch', paths: ['docs/stray.md'], checkPassed: true },
      { id: 'inside', branch: 'inside-branch', paths: ['docs'], checkPassed: true },
    ])

    expect(outcome).toEqual([
      { id: 'stray', branch: 'stray-branch', status: 'held', reason: 'changed files outside its assignment paths', outsidePaths: ['base.txt'] },
      { id: 'inside', branch: 'inside-branch', status: 'merged' },
    ])
    expect(await git(root, ['show', 'target:base.txt'])).toBe('base')
    expect(await git(root, ['show', 'target:docs/inside.md'])).toBe('inside')
  })
})

const git = async (cwd: string, args: readonly string[]): Promise<string> => {
  const { stdout } = await execFile(
    'git', ['-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' },
  )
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
