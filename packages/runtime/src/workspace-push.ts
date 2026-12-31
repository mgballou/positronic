import { execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'

import { cleanGitDiagnostic } from './git-diagnostics.js'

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
    const { stdout, stderr } = await execFile(command, [...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } })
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

export function gitCommandDetail(result: GitCommandResult): string {
  return cleanGitDiagnostic(result.stderr.trim() || result.stdout.trim()) || `git exited with code ${result.code}`
}

function isCredentialsLocked(detail: string): boolean {
  return /VAULT_LOCKED|Permission denied \(publickey\)/i.test(detail)
}

function successfulPush(result: GitCommandResult, ref: string, commits: number): PushOutcome {
  const statuses = result.stdout.split('\n').filter(line => /^[ =*+!-]\t/.test(line))
  return statuses.length > 0 && statuses.every(line => {
    const [flag, refspec] = line.split('\t')
    return flag === '=' && refspec?.endsWith(':' + ref)
  }) ? { kind: 'up-to-date' } : { kind: 'pushed', commits }
}

/** Push a workspace branch and report the result confirmed by Git's transport. */
export async function pushWorkspace(
  runner: GitCommandRunner = runGit,
  cwd: string,
  branch: string,
): Promise<PushOutcome> {
  const ref = 'refs/heads/' + branch
  const resolved = await runner('git', ['rev-parse', '--verify', ref], cwd)
  if (resolved.code !== 0) return { kind: 'refused', detail: gitCommandDetail(resolved) }
  const sha = resolved.stdout.trim()
  const range = 'refs/remotes/origin/' + branch + '..' + sha
  const counted = await runner('git', ['rev-list', '--count', range], cwd)
  const countText = counted.stdout.trim()
  const count = counted.code === 0 && /^\d+$/.test(countText) ? Number(countText) : undefined
  const refspec = sha + ':' + ref
  const push = ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no']
  const pushed = await runner('git', ['-c', 'core.sshCommand=ssh -o BatchMode=yes', ...push, 'origin', refspec], cwd)
  if (pushed.code === 0) return successfulPush(pushed, ref, count ?? 0)

  const detail = gitCommandDetail(pushed)
  // Git exits 1 for a pre-push hook refusal or a rejected update, even if
  // its diagnostics mention SSH credentials. A fatal transport error exits 128.
  if (pushed.code !== 128 || !isCredentialsLocked(pushed.stderr)) return { kind: 'refused', detail }

  // Only translate a single GitHub SSH destination. Never persist credentials or a URL.
  const remote = await runner('git', ['remote', 'get-url', '--push', '--all', 'origin'], cwd)
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([\w-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote.stdout.trim())
  if (remote.code !== 0 || !match) return { kind: 'credentials-locked', detail }
  const retry = await runner('git', [
    '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    '-c', 'credential.interactive=false', ...push, 'https://github.com/' + match[1] + '.git', refspec,
  ], cwd)
  if (retry.code === 0) return successfulPush(retry, ref, count ?? 0)
  const failure = gitCommandDetail(retry)
  return { kind: retry.code === 128 && (isCredentialsLocked(retry.stderr) || /authentication failed|could not read username/i.test(retry.stderr))
    ? 'credentials-locked' : 'refused', detail: failure }
}
