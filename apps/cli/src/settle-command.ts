/**
 * `positronic run end`: end runs whose daemons are gone.
 *
 * A daemon that dies writes no `run.ended`. The run stays open in its log, and a later run no longer
 * counts its rows against its seats. Legacy views that replay the log still show the open run.
 * This writes the ending and abandons any rows that were still running.
 *
 * **It takes the run's claim first.** A live daemon holds that claim until it closes, so a run with a
 * live holder is refused, and a daemon that boots the same run during the write waits on the claim
 * or finds the log already ended. **It writes nothing else**: no pane is closed and no row is moved.
 */

import { lstat, readdir } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

import { readLogEnd } from '@positronic/runtime'

import { absPath, instant, runId, taskId } from '../../../packages/deciding/src/index.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { readModelOfLog } from '../../../packages/deciding/src/read-model.js'
import { runClaimResource } from '../../daemon/src/claim.js'
import type { Env, Result } from './control.js'
import { REFUSED, USAGE, WRITTEN, stateDir } from './control.js'
import { readConfig } from './install-config.js'
import { RUN_EDGE_KINDS } from './active-run.js'
import { cliInvocation, repairCommand, shellQuote } from './repair-command.js'

const SETTLE_USAGE = 'usage: positronic run end (<run>... | --all-dead) --folder <instance folder> [--why <text>]'
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'
const quiet = { code: WRITTEN, stdout: '', stderr: '' }

export async function settleCommand(args: readonly string[], env: Env = process.env, now: () => number = Date.now, refuseEnded = false): Promise<Result> {
  let folder: string | undefined
  const names: string[] = []
  let allDead = false
  let why: string | undefined
  const usage = { code: USAGE, stdout: '', stderr: `${SETTLE_USAGE}\n` }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--folder' && folder === undefined) {
      folder = args[++i]
      if (!folder || folder.startsWith('--')) return usage
    } else if (arg === '--why' && why === undefined) {
      why = args[++i]
      if (why === undefined || why.trim() === '' || why.startsWith('--')) return usage
    } else if (arg === '--all-dead' && !allDead) allDead = true
    else if (arg === '--run') {
      const name = args[++i]
      if (name === undefined || !PLAIN_NAME.test(name)) return usage
      names.push(name)
    } else if (PLAIN_NAME.test(arg)) names.push(arg)
    else return usage
  }
  if (folder === undefined || (allDead ? names.length !== 0 : names.length === 0)) return usage
  try {
    const config = await readConfig(folder)
    const home = env['HOME'] ?? homedir()
    const instanceDir = stateDir(config.name, env, home)
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
    const runs = allDead ? await listedRuns(instanceDir) : [...new Set(names)]
    let stdout = ''
    let stderr = ''
    let code = WRITTEN
    for (const run of runs) {
      const result = await endRun(run, { config, instanceDir, locks, allDead, refuseEnded, why, now })
      stdout += result.stdout
      stderr += result.stderr
      if (result.code !== WRITTEN) code = result.code
    }
    if (allDead && code === WRITTEN && stdout === '') stdout = 'No dead runs to end\n'
    return { code, stdout, stderr }
  } catch (error) {
    return { code: REFUSED, stdout: '', stderr: `${String(error)}\n` }
  }
}

async function listedRuns(instanceDir: string): Promise<string[]> {
  const entries = await readdir(join(instanceDir, 'runs'), { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  return entries.filter(entry => entry.isDirectory() && PLAIN_NAME.test(entry.name)).map(entry => entry.name).sort()
}

const statIfPresent = (path: string) => lstat(path).catch((error: unknown) => {
  if (missing(error)) return null
  throw error
})

type EndOptions = {
  config: Awaited<ReturnType<typeof readConfig>>
  instanceDir: string
  locks: ReturnType<typeof machineLocks>
  allDead: boolean
  refuseEnded: boolean
  why: string | undefined
  now: () => number
}

async function endRun(run: string, { config, instanceDir, locks, allDead, refuseEnded, why, now }: EndOptions): Promise<Result> {
  try {
    const claim = await locks.acquire({ kind: 'resource', resource: runClaimResource(config.name, run) }, { wait: 0 })
    if (claim.kind === 'busy') {
      if (allDead) return quiet
      const stopArgs = `--run ${shellQuote(run)} --instance ${shellQuote(config.name)}`
      const stop = repairCommand(config, 'stop', stopArgs, cliInvocation())
      return { code: REFUSED, stdout: '', stderr: `${run} is held by a live daemon (pid ${String(claim.holder.pid)}); stop it with ${stop}\n` }
    }
    try {
      const folder = join(instanceDir, 'runs', run)
      const path = join(folder, 'log.jsonl')
      // Check under the claim. Opening a log can create it or truncate an uncommitted tail.
      const directory = await statIfPresent(folder)
      const file = directory?.isDirectory() && await statIfPresent(path)
      const end = file && file.isFile() ? await readLogEnd(path, RUN_EDGE_KINDS) : null
      if (end === null) {
        return allDead ? quiet : { code: REFUSED, stdout: '', stderr: `${run} has no log under ${join(instanceDir, 'runs')}\n` }
      }
      if (end.kind === 'run.ended') {
        if (allDead) return quiet
        return refuseEnded
          ? { code: REFUSED, stdout: '', stderr: `${run} already ended; nothing written\n` }
          : { code: WRITTEN, stdout: `${run} already ended; nothing written\n`, stderr: '' }
      }

      const log = await FileEventLog.open(absPath(instanceDir), runId(run))
      try {
        const events = await log.events()
        const origin = { kind: 'human', via: 'cli', operator: userInfo().username } as const
        const state = readModelOfLog(events.map((event) => JSON.stringify(event)), null)
        for (const row of state.rows) {
          if (row.kind !== 'running') continue
          const abandonedAt = instant(now())
          await log.append({
            kind: 'task.abandoned', task: taskId(row.id), why: 'agent-crashed',
            lastSignal: { kind: 'went-working', at: instant(row.since) },
            at: abandonedAt, origin, causedBy: null,
          })
        }
        await log.append({
          kind: 'run.ended', outcome: 'crashed', at: instant(now()), origin, causedBy: null,
        })
      } finally {
        await log.close()
      }
    } finally {
      await claim.lock.release()
    }
    const note = why === undefined ? '' : `: ${why.trim()}`
    return { code: WRITTEN, stdout: `${run} ended as crashed${note} (no live daemon held it)\n`, stderr: '' }
  } catch (error) {
    return { code: REFUSED, stdout: '', stderr: `${run}: ${String(error)}\n` }
  }
}
