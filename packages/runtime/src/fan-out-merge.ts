import { execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'

import { cleanGitDiagnostic } from './git-diagnostics.js'

const execFile = promisify(callbackExecFile)

/** Structural projection of fan-out results needed to merge verified branches. */
export type FanOutMergeCandidate = {
  readonly id: string
  readonly branch: string
  /** The assignment's paths. A branch that changed any file outside them is held. */
  readonly paths: readonly string[]
  readonly checkPassed: boolean
  readonly reason?: string
}

export type FanOutMergeRecord =
  | { readonly id: string; readonly branch: string; readonly status: 'merged' }
  | {
      readonly id: string
      readonly branch: string
      readonly status: 'held'
      readonly reason: string
      readonly conflictingPaths?: readonly string[]
      readonly outsidePaths?: readonly string[]
    }

/**
 * Merge results in order into a target branch. The input is a structural
 * projection of MergeOutcome: callers provide each result's id, branch,
 * assignment paths and check state. A result is held when its check failed,
 * when its branch changed files outside its paths, or when git finds a conflict.
 */
export const mergeVerifiedResults = async (
  repositoryPath: string,
  targetBranch: string,
  results: readonly FanOutMergeCandidate[],
): Promise<FanOutMergeRecord[]> => {
  await git(repositoryPath, ['switch', targetBranch])
  const records: FanOutMergeRecord[] = []

  for (const result of results) {
    if (!result.checkPassed) {
      records.push({
        id: result.id,
        branch: result.branch,
        status: 'held',
        reason: result.reason ?? 'result was not verified',
      })
      continue
    }

    const outsidePaths = await changesOutsidePaths(repositoryPath, targetBranch, result.branch, result.paths)
    if (outsidePaths.length > 0) {
      records.push({
        id: result.id,
        branch: result.branch,
        status: 'held',
        reason: 'changed files outside its assignment paths',
        outsidePaths,
      })
      continue
    }

    try {
      await git(repositoryPath, ['merge', '--no-edit', result.branch])
      records.push({ id: result.id, branch: result.branch, status: 'merged' })
    } catch (error) {
      const conflictingPaths = await git(repositoryPath, [
        'diff', '--name-only', '--diff-filter=U',
      ])
      const paths = conflictingPaths.split('\n').filter((path) => path.length > 0)
      const mergeHead = await git(repositoryPath, [
        'rev-parse', '--quiet', '--verify', 'MERGE_HEAD',
      ]).catch(() => '')
      if (mergeHead.length > 0) await git(repositoryPath, ['merge', '--abort'])
      const message = commandErrorMessage(error)

      records.push({
        id: result.id,
        branch: result.branch,
        status: 'held',
        reason: paths.length > 0 ? 'merge conflict' : message,
        ...(paths.length > 0 ? { conflictingPaths: paths } : {}),
      })
    }
  }

  return records
}

/**
 * The files a branch changed since it left the target, read from git rather
 * than from the result's own path list, that fall outside the given paths.
 */
export const changesOutsidePaths = async (
  repositoryPath: string,
  targetBranch: string,
  branch: string,
  paths: readonly string[],
): Promise<string[]> => {
  const changed = await git(repositoryPath, [
    'diff', '--name-only', '--no-renames', '-z', `${targetBranch}...${branch}`,
  ])
  return changed
    .split('\0')
    .filter((path) => path.length > 0)
    .filter((path) => !paths.some((allowed) => path === allowed || path.startsWith(`${allowed}/`)))
}

const git = async (repositoryPath: string, args: readonly string[]): Promise<string> => {
  const { stdout } = await execFile('git', [
    '-c', 'commit.gpgsign=false', '-C', repositoryPath, ...args,
  ], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  })
  return stdout.trimEnd()
}

const commandErrorMessage = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr
    if (typeof stderr === 'string' && stderr.trim().length > 0) return cleanGitDiagnostic(stderr.trim())
  }
  return error instanceof Error ? cleanGitDiagnostic(error.message) : 'git merge failed'
}
