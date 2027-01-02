import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFile } from '@positronic/runtime'

export type CommitExecutor = (args: readonly string[], cwd: string, timeoutMs: number) => void

export type UnsignedCommitEvent = {
  readonly kind: 'commit.unsigned'
  readonly task: string
  readonly message: string
}

const SIGNING_TIMEOUT_MS = 10_000

// Git runs this executable in place of the signer. Timing out Git itself
// could interrupt a hook or leave a signer running with an open terminal.
const signerScript = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const result = spawnSync(process.env.POSITRONIC_SIGNER, process.argv.slice(2), {
  stdio: 'inherit', timeout: Number(process.env.POSITRONIC_SIGN_WAIT), killSignal: 'SIGKILL',
})
if (result.error?.code === 'ETIMEDOUT') require('node:fs').mkdirSync(__dirname + '/timeout')
process.exitCode = result.status ?? 1
`

/** `git commit --only` reads the disk, so a file at a deleted path would be committed in place of the deletion. */
export function refuseRestored(deleted: readonly string[], cwd: string) {
  const restored = deleted.filter(path => lstatSync(join(cwd, path), { throwIfNoEntry: false }))
  if (restored.length) {
    throw new Error('Git records a deletion, but the path still exists: ' + restored.join(', ')
      + '. Move it away to commit the deletion, or unstage the deletion to commit the file.')
  }
}

export async function commitFiles(branch: string, message: string, paths: string[], deleted: string[], cwd: string) {
  const config = (key: string, fallback: string) =>
    execFileSync('git', ['config', '--default', fallback, '--get', key], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const format = config('gpg.format', 'openpgp').toLowerCase()
  const key = 'gpg.' + format + '.program'
  const program = config(key, format === 'ssh' ? 'ssh-keygen' : format === 'x509' ? 'gpgsm' : config('gpg.program', 'gpg'))
  const folder = await mkdtemp(join(tmpdir(), 'positronic-sign-'))
  const signer = join(folder, 'sign.cjs')
  try {
    await createFile(signer, signerScript)
    await chmod(signer, 0o700)
    const execute: CommitExecutor = (args, cwd, timeoutMs) => {
      // A hook can restore a file before the unsigned retry reads the disk again.
      refuseRestored(deleted, cwd)
      const trailer = args[0] === '--no-gpg-sign' ? ['--trailer', 'Unsigned-Reason: signing timeout'] : []
      try {
        execFileSync('git', ['-c', key + '=' + signer, '--literal-pathspecs', 'commit', ...trailer, ...args], {
          cwd, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, POSITRONIC_SIGNER: program, POSITRONIC_SIGN_WAIT: String(timeoutMs) },
        })
      } catch (error) {
        if (!trailer.length && existsSync(join(folder, 'timeout'))) {
          throw Object.assign(new Error('Signing timed out'), { code: 'ETIMEDOUT' })
        }
        throw error
      }
    }
    return commitWithSigningFallback(branch, ['--only', '-m', message, '--', ...paths], cwd, execute)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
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
  execute: CommitExecutor,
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
