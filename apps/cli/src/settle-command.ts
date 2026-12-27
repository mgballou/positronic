/**
 * `positronic run end <run> --folder <instance folder>`: end a run whose daemon is gone.
 *
 * A daemon that dies writes no `run.ended`. The run stays open in its log, and a later run no longer
 * counts its rows against its seats (the daemon asks whether a live process holds the run's claim),
 * but its status, its recap and `positronic status` still call it running. This writes the ending.
 *
 * **It takes the run's claim first.** A live daemon holds that claim until it closes, so a run with a
 * live holder is refused, and a daemon that boots the same run during the write waits on the claim
 * or finds the log already ended. **It writes nothing else**: no pane is closed and no row is moved.
 */

import { stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

import { absPath, instant, runId, taskId } from '../../../packages/deciding/src/index.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { readModelOfLog } from '../../../packages/deciding/src/read-model.js'
import { runClaimResource } from '../../daemon/src/claim.js'
import type { Env, Result } from './control.js'
import { REFUSED, USAGE, WRITTEN, stateDir } from './control.js'
import { readConfig } from './install-config.js'
import { cliInvocation, repairCommand, shellQuote } from './repair-command.js'

const SETTLE_USAGE = 'usage: positronic run end <run> --folder <instance folder> [--why <text>]'
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export async function settleCommand(args: readonly string[], env: Env = process.env, now: () => number = Date.now, refuseEnded = false): Promise<Result> {
  let folder: string | undefined
  let run: string | undefined
  let why: string | undefined
  const usage = { code: USAGE, stdout: '', stderr: `${SETTLE_USAGE}\n` }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--folder') folder = args[++i]
    else if (arg === '--why') {
      why = args[++i]
      if (why === undefined || why.trim() === '' || why.startsWith('--')) return usage
    }
    else if (arg === '--run') run = args[++i]
    else if (!arg.startsWith('-') && run === undefined) run = arg
    else return usage
  }
  if (folder === undefined || run === undefined || !PLAIN_NAME.test(run)) return usage
  try {
    const config = await readConfig(folder)
    const home = env['HOME'] ?? homedir()
    const instanceDir = stateDir(config.name, env, home)
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
    const claim = await locks.acquire({ kind: 'resource', resource: runClaimResource(config.name, run) }, { wait: 0 })
    if (claim.kind === 'busy') {
      const stopArgs = `--run ${shellQuote(run)} --instance ${shellQuote(config.name)}`
      const stop = repairCommand(config, 'stop', stopArgs, cliInvocation())
      return { code: REFUSED, stdout: '', stderr: `${run} is held by a live daemon (pid ${String(claim.holder.pid)}); stop it with ${stop}\n` }
    }
    try {
      // Opening a log makes it, and a typo should not leave an empty run folder for the daemon to count.
      if (!(await stat(join(instanceDir, 'runs', run, 'log.jsonl')).then((file) => file.isFile(), () => false))) {
        return { code: REFUSED, stdout: '', stderr: `${run} has no log under ${join(instanceDir, 'runs')}\n` }
      }
      const log = await FileEventLog.open(absPath(instanceDir), runId(run))
      try {
        const events = await log.events()
        const lastClaim = events.findLastIndex((event) => event.kind === 'run.claimed')
        if (events.findLastIndex((event) => event.kind === 'run.ended') > lastClaim) {
          return refuseEnded
            ? { code: REFUSED, stdout: '', stderr: `${run} already ended; nothing written\n` }
            : { code: WRITTEN, stdout: `${run} already ended; nothing written\n`, stderr: '' }
        }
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
    return { code: WRITTEN, stdout: `${run} ended as crashed${why === undefined ? '' : `: ${why.trim()}`} (no live daemon held it)\n`, stderr: '' }
  } catch (error) {
    return { code: REFUSED, stdout: '', stderr: `${String(error)}\n` }
  }
}
