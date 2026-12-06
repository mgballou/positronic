import { execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFile = promisify(callbackExecFile)

export type PushOutcome =
  | { readonly kind: 'pushed'; readonly commits: number }
  | { readonly kind: 'up-to-date' }
  | { readonly kind: 'credentials-locked'; readonly detail: string }
  | { readonly kind: 'refused'; readonly detail: string }

export interface GitCommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type GitCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => Promise<GitCommandResult>

async function runGit(command: string, args: readonly string[], cwd: string): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFile(command, [...args], { cwd, encoding: 'utf8' })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const result = error as Error & { code?: number | string; stdout?: string; stderr?: string }
    return {
      code: typeof result.code === 'number' ? result.code : 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? result.message,
    }
  }
}

function detailOf(result: GitCommandResult): string {
  return result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.code}`
}

function isCredentialsLocked(detail: string): boolean {
  return /VAULT_LOCKED|Permission denied \(publickey\)/i.test(detail)
}

/** Push a workspace branch, skipping SSH entirely when its tracking ref is current. */
export async function pushWorkspace(
  runner: GitCommandRunner = runGit,
  cwd: string,
  branch: string,
): Promise<PushOutcome> {
  const counted = await runner('git', ['rev-list', '--count', '@{upstream}..HEAD'], cwd)
  const countText = counted.stdout.trim()
  const count = counted.code === 0 && /^\d+$/.test(countText) ? Number(countText) : Number.NaN

  if (counted.code === 0 && count === 0) return { kind: 'up-to-date' }

  const pushed = await runner('git', ['push', 'origin', branch], cwd)
  if (pushed.code === 0) {
    return { kind: 'pushed', commits: Number.isFinite(count) && count >= 0 ? count : 0 }
  }

  const detail = detailOf(pushed)
  return isCredentialsLocked(detail)
    ? { kind: 'credentials-locked', detail }
    : { kind: 'refused', detail }
}
