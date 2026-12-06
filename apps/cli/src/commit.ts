import { execFileSync } from 'node:child_process'

export type CommitExecutor = (args: readonly string[], cwd: string, timeoutMs: number) => void

export type UnsignedCommitEvent = {
  readonly kind: 'commit.unsigned'
  readonly task: string
  readonly message: string
}

const SIGNING_TIMEOUT_MS = 10_000

const executeCommit: CommitExecutor = (args, cwd, timeoutMs) => {
  execFileSync('git', ['commit', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  })
}

const timedOut = (error: unknown): boolean =>
  error !== null &&
  typeof error === 'object' &&
  'code' in error &&
  error.code === 'ETIMEDOUT'

/** Retry unsigned only when Git's signing attempt exceeds its bounded wait. */
export function commitWithSigningFallback(
  task: string,
  args: readonly string[],
  cwd: string,
  execute: CommitExecutor = executeCommit,
  timeoutMs = SIGNING_TIMEOUT_MS,
): UnsignedCommitEvent | null {
  try {
    execute(args, cwd, timeoutMs)
    return null
  } catch (error) {
    if (!timedOut(error)) throw error
    execute(['--no-gpg-sign', ...args], cwd, timeoutMs)
    const messageIndex = args.indexOf('-m')
    const message = messageIndex < 0 ? '(no commit message)' : (args[messageIndex + 1] ?? '')
    return { kind: 'commit.unsigned', task, message }
  }
}
