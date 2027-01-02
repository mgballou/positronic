import { execFileSync } from 'node:child_process'

import { cleanGitDiagnostic } from '@positronic/runtime'

import type { HostConfig } from './config.js'

/** The host could not be asked: asleep, off the network, refused or too slow. Not evidence about its agents. */
export class HostUnreachable extends Error {}

/** The host answered and the command failed there. */
export class HostCommandFailed extends Error {}

/** Run one POSIX shell script on a host and return its standard output. */
export type Shell = (host: HostConfig, script: string, timeoutMs?: number) => string

export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/** A host path as a shell word; `~/` means the home of the user the script runs as. */
export const pathWord = (path: string): string =>
  path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path)

const DEFAULT_TIMEOUT_MS = 30_000
const CONNECT_SECONDS = 8

/** A non-interactive ssh shell has a short PATH; these are where package managers put tools. */
const PATH_TAIL = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"; export PATH'

/** The argument list for one call: key sign-in only, bounded, no prompt of any kind, no forwarding. */
export function sshArgs(user: string, address: string, script: string): string[] {
  const options = [
    'BatchMode=yes', `ConnectTimeout=${String(CONNECT_SECONDS)}`, 'PasswordAuthentication=no',
    'KbdInteractiveAuthentication=no', 'ForwardAgent=no', 'ClearAllForwardings=yes',
    'ServerAliveInterval=5', 'ServerAliveCountMax=2',
  ]
  return [...options.flatMap((option) => ['-o', option]), `${user}@${address}`, `sh -c ${quote(`${PATH_TAIL}; ${script}`)}`]
}

type Failure = { readonly status?: number | null; readonly signal?: string | null; readonly code?: string; readonly stderr?: unknown }

const lastLine = (stderr: unknown): string => cleanGitDiagnostic(String(stderr ?? '')).trim().split('\n').at(-1)?.slice(0, 300) ?? ''

/** The real transport: `sh` for the local host, `ssh` for the others. */
export const hostShell = (env: Readonly<Record<string, string | undefined>> = process.env): Shell =>
  (host, script, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    const reach = host.reach
    const [program, args] = reach.kind === 'local'
      ? ['sh', ['-c', script]] as const
      : ['ssh', sshArgs(reach.user, reach.address, script)] as const
    try {
      return execFileSync(program, [...args], {
        encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024, env: env as NodeJS.ProcessEnv,
      })
    } catch (error) {
      const failure = error as Failure
      const timedOut = failure.code === 'ETIMEDOUT' || (failure.signal !== undefined && failure.signal !== null)
      if (reach.kind === 'ssh' && (timedOut || failure.status === 255 || failure.code === 'ENOENT')) {
        throw new HostUnreachable(`host ${host.name} is unreachable: ${timedOut ? 'the call timed out' : lastLine(failure.stderr)}`)
      }
      // herdr reports its errors as JSON on stdout or stderr, and callers look for their codes in the message.
      const said = lastLine(failure.stderr) || lastLine((error as { stdout?: unknown }).stdout)
      throw new HostCommandFailed(`command failed on host ${host.name}: ${said || `exit ${String(failure.status)}`}`)
    }
  }
