import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { readText } from '@positronic/runtime'

import { runClaimIsLive, runClaimResource } from '../../daemon/src/claim.js'
import { holderIsDead, systemProbe } from '../../../packages/locks/src/index.js'
import type { MachineLocks, ProcessProbe } from '../../../packages/locks/src/index.js'

export type ActiveRun = { readonly run: string; readonly pid: number }

/** JSONL records are committed only once the newline is present. */
export function committedLogKinds(text: string): unknown[] {
  return text.split('\n').slice(0, -1).map(line => {
    try {
      const event: unknown = JSON.parse(line)
      if (event !== null && typeof event === 'object' && 'kind' in event) return event.kind
    } catch { /* A malformed JSONL record has no event kind. */ }
    return undefined
  })
}

/** The events that open or end a run. */
export const RUN_EDGE_KINDS = ['run.claimed', 'run.started', 'run.ended'] as const

/** Which of them came last, or undefined when the text holds none, as the end of a long log may. */
export function lastRunEdge(text: string): typeof RUN_EDGE_KINDS[number] | undefined {
  return committedLogKinds(text).flatMap(kind => RUN_EDGE_KINDS.find(edge => edge === kind) ?? []).at(-1)
}

/** Whether the run has ended, with no claim or start after it. */
export function runLogEnded(text: string): boolean {
  return lastRunEdge(text) === 'run.ended'
}

/** Whether a live daemon holds this one run's claim. It answers yes or no and reads no run state. */
export function runIsHeld(locks: MachineLocks, instance: string, run: string): Promise<boolean> {
  return runClaimIsLive(locks, instance, run)
}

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
    const text = await readText(join(stateInstanceDir, 'runs', entry.name, 'log.jsonl')).catch(() => null)
    if (text !== null && runLogEnded(text)) continue
    const holders = await locks.holders({ kind: 'resource', resource: runClaimResource(instance, entry.name) })
    const live = holders.find((holder) => !holderIsDead(holder, probe))
    if (live !== undefined) active.push({ run: entry.name, pid: live.pid })
  }
  return active
}
