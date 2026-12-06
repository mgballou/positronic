import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { readText } from '@positronic/runtime'

import { runClaimResource } from '../../daemon/src/claim.js'
import { holderIsDead, systemProbe } from '../../../packages/locks/src/index.js'
import type { MachineLocks, ProcessProbe } from '../../../packages/locks/src/index.js'

export type ActiveRun = { readonly run: string; readonly pid: number }

/**
 * The runs of `instance` that a live daemon still holds. A daemon holds its run
 * claim from boot until it closes, so a run whose claim has a live holder is
 * running, and one whose holder died (a crash that left the log open) is not:
 * waiting for that one would never end.
 *
 * A run whose log says `run.ended` is over even if its daemon still holds the
 * claim: the development daemon (`pnpm --filter @positronic/daemon start`)
 * keeps polling, and so keeps its claim, until it is signalled.
 *
 * Only runs with a folder count. The weekly scheduler keeps long-lived claims
 * of its own (`positronic schedule run` holds them for as long as it is up) and
 * those have no run folder; counting them would defer every upgrade for good.
 * A run that is still booting has no folder for a few milliseconds, and an
 * upgrade that lands in that gap is not caught. `stateInstanceDir` is
 * `$XDG_STATE_HOME/positronic/<instance>`.
 */
/** Whether the run's log ends in `run.ended`, with no claim or start after it. An unreadable log says nothing. */
async function runEnded(log: string): Promise<boolean> {
  const text = await readText(log).catch(() => null) ?? ''
  let ended = false
  for (const line of text.split('\n')) {
    if (line.includes('"kind":"run.ended"')) ended = true
    else if (line.includes('"kind":"run.claimed"') || line.includes('"kind":"run.started"')) ended = false
  }
  return ended
}

export async function activeRuns(
  instance: string,
  stateInstanceDir: string,
  locks: MachineLocks,
  probe: ProcessProbe = systemProbe,
): Promise<readonly ActiveRun[]> {
  const entries = await readdir(join(stateInstanceDir, 'runs'), { withFileTypes: true }).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const active: ActiveRun[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (await runEnded(join(stateInstanceDir, 'runs', entry.name, 'log.jsonl'))) continue
    const holders = await locks.holders({ kind: 'resource', resource: runClaimResource(instance, entry.name) })
    const live = holders.find((holder) => !holderIsDead(holder, probe))
    if (live !== undefined) active.push({ run: entry.name, pid: live.pid })
  }
  return active
}
