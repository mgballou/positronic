import { execFile as callbackExecFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { changesOutsidePaths, mergeVerifiedResults } from './fan-out-merge.js'
import type { FanOutMergeCandidate, FanOutMergeRecord } from './fan-out-merge.js'

/** FanOutVerifyResult.merges uses this type; re-exported here so it stays nameable. */
export type { FanOutMergeRecord } from './fan-out-merge.js'

const execFile = promisify(callbackExecFile)
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_OUTPUT_TAIL_LENGTH = 4_000

export type FanOutVerifyCandidate = {
  readonly id: string
  readonly branch: string
  /** The assignment's paths. A branch that changed any file outside them fails its check. */
  readonly paths: readonly string[]
  readonly checkPassed: boolean
  readonly reason?: string
}

export type FanOutCheckRecord = {
  readonly id: string
  readonly branch: string
  readonly exitCode: number | null
  readonly outputTail: string
  readonly passed: boolean
  readonly reason?: string
  readonly outsidePaths?: readonly string[]
}

export type FanOutVerifyOptions = {
  readonly timeoutMs?: number
  readonly outputTailLength?: number
  readonly tempDirectory?: string
}

export type FanOutVerifyResult = {
  readonly checks: FanOutCheckRecord[]
  readonly merges: FanOutMergeRecord[]
}

/**
 * The one entry point before a merge: hold a branch that changed files outside
 * its assignment paths, run the same stated check command against each other
 * candidate branch, and merge only passing branches. After each merge the
 * command runs again on the target; a merge that breaks it is undone and held,
 * so two branches that pass alone cannot break the target together.
 */
export const verifyAndMergeResults = async (
  repositoryPath: string,
  targetBranch: string,
  results: readonly FanOutVerifyCandidate[],
  checkCommand: string,
  options: FanOutVerifyOptions = {},
): Promise<FanOutVerifyResult> => {
  const checks: FanOutCheckRecord[] = []
  const merges: FanOutMergeRecord[] = []

  for (const result of results) {
    const check = await checkCandidate(repositoryPath, targetBranch, result, checkCommand, options)
    checks.push(check)
    const candidate: FanOutMergeCandidate = {
      id: result.id,
      branch: result.branch,
      paths: result.paths,
      checkPassed: check.passed,
      ...(check.passed ? {} : { reason: check.reason ?? 'branch check failed' }),
    }
    const before = check.passed ? await git(repositoryPath, ['rev-parse', '--verify', targetBranch]) : ''
    const [merge] = await mergeVerifiedResults(repositoryPath, targetBranch, [candidate])
    if (merge === undefined) continue
    if (merge.status === 'held') {
      merges.push(merge)
      continue
    }

    const targetCheck = await verifyBranch(repositoryPath, { id: result.id, branch: targetBranch }, checkCommand, options)
    checks.push(targetCheck)
    if (targetCheck.passed) {
      merges.push(merge)
      continue
    }
    await git(repositoryPath, ['reset', '--keep', before])
    merges.push({
      id: result.id,
      branch: result.branch,
      status: 'held',
      reason: `the merged target failed the check: ${targetCheck.reason ?? 'branch check failed'}`,
    })
  }

  return { checks, merges }
}

const checkCandidate = async (
  repositoryPath: string,
  targetBranch: string,
  result: FanOutVerifyCandidate,
  checkCommand: string,
  options: FanOutVerifyOptions,
): Promise<FanOutCheckRecord> => {
  const failed = (reason: string, outsidePaths?: readonly string[]): FanOutCheckRecord => ({
    id: result.id,
    branch: result.branch,
    exitCode: null,
    outputTail: '',
    passed: false,
    reason,
    ...(outsidePaths === undefined ? {} : { outsidePaths }),
  })

  if (!result.checkPassed) return failed(result.reason ?? 'result failed its rubric check')
  const outsidePaths = await changesOutsidePaths(repositoryPath, targetBranch, result.branch, result.paths)
  if (outsidePaths.length > 0) return failed('changed files outside its assignment paths', outsidePaths)
  return verifyBranch(repositoryPath, result, checkCommand, options)
}

const verifyBranch = async (
  repositoryPath: string,
  result: Pick<FanOutVerifyCandidate, 'id' | 'branch'>,
  checkCommand: string,
  options: FanOutVerifyOptions,
): Promise<FanOutCheckRecord> => {
  let worktreePath: string | undefined
  try {
    worktreePath = await mkdtemp(join(options.tempDirectory ?? tmpdir(), 'positronic-fan-out-check-'))
    await rm(worktreePath, { recursive: true, force: true })
    await git(repositoryPath, ['worktree', 'add', '--detach', worktreePath, result.branch])
    const { stdout, stderr } = await execFile('sh', ['-c', checkCommand], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    })
    const outputTail = tail(`${stdout}${stderr}`, options.outputTailLength ?? DEFAULT_OUTPUT_TAIL_LENGTH)
    return {
      id: result.id,
      branch: result.branch,
      exitCode: 0,
      outputTail,
      passed: true,
    }
  } catch (error) {
    const fields = error as { code?: unknown; killed?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown }
    const timedOut = fields.killed === true || fields.signal === 'SIGTERM' || fields.code === 'ETIMEDOUT'
    const exitCode = typeof fields.code === 'number' ? fields.code : null
    const outputTail = tail(`${asText(fields.stdout)}${asText(fields.stderr)}`, options.outputTailLength ?? DEFAULT_OUTPUT_TAIL_LENGTH)
    const reason = timedOut ? 'check timed out' : `check command failed with exit code ${exitCode ?? 'unknown'}`
    return { id: result.id, branch: result.branch, exitCode, outputTail, passed: false, reason }
  } finally {
    if (worktreePath !== undefined) {
      await git(repositoryPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => undefined)
      await rm(worktreePath, { recursive: true, force: true })
    }
  }
}

const git = async (repositoryPath: string, args: readonly string[]): Promise<string> => {
  const { stdout } = await execFile('git', [
    '-c', 'commit.gpgsign=false', '-C', repositoryPath, ...args,
  ], { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 })
  return stdout.trimEnd()
}

const tail = (output: string, length: number): string => output.slice(-Math.max(0, length)).trimEnd()
const asText = (value: unknown): string => typeof value === 'string' ? value : ''
