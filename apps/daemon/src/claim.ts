import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { holderIsDead, systemProbe } from '../../../packages/locks/src/index.js'
import type { HeldLock, MachineLocks, ProcessProbe } from '../../../packages/locks/src/index.js'
import { readText, replaceFile } from '../../../packages/runtime/src/index.js'

export type DaemonClaims = {
  readonly lane: HeldLock
  readonly run: HeldLock
  release(): Promise<void>
}

export type AlreadyClaim = { readonly kind: 'already'; readonly run: string; readonly pid: number }

const lockName = (kind: 'instance' | 'lane' | 'run', instance: string, key: string): string =>
  `daemon-${kind}-${createHash('sha256').update(JSON.stringify([instance, key])).digest('hex')}`

/** The lane claim is held even before the daemon opens its run log. */
export const laneClaimResource = (instance: string, lane: string): string => lockName('lane', instance, lane)

/** The machine lock a daemon holds for one run of one instance, for anything that asks whether the run is live. */
export const runClaimResource = (instance: string, run: string): string => lockName('run', instance, run)
export const instanceClaimResource = (instance: string): string => lockName('instance', instance, instance)

// Repo scopes provide an exclusive lock for rename and disjoint sub-locks for
// concurrent daemon sessions. The scope identifies the instance, not a checkout.
export const instanceMoveTarget = (instance: string) =>
  ({ kind: 'repo', repo: join('/.positronic-activity', lockName('instance', instance, 'rename')) } as const)

export async function claimDaemonActivity(locks: MachineLocks, instance: string): Promise<HeldLock> {
  const { repo } = instanceMoveTarget(instance)
  const target = { kind: 'sub', repo, paths: [randomUUID()] } as const
  let activity = await locks.acquire(target)
  // Concurrent boots can exhaust the lock library's short publication wait.
  // Only an exclusive holder means a rename is in progress.
  for (let attempt = 0; activity.kind === 'busy' && activity.holder.kind === 'gate' && attempt < 4; attempt++) {
    activity = await locks.acquire(target)
  }
  if (activity.kind === 'held') return activity.lock
  if (activity.holder.kind === 'repo') throw new Error(`Instance ${instance} is being renamed`)
  throw new Error(`Instance ${instance} claims are busy; retry the run`)
}

/**
 * Whether a live daemon holds the run's claim. A daemon holds it from boot until it closes, so a run whose
 * claim has no live holder (a crash left the file, or none was ever taken) has no process behind it.
 */
export async function runClaimIsLive(
  locks: MachineLocks,
  instance: string,
  run: string,
  probe: ProcessProbe = systemProbe,
): Promise<boolean> {
  const holders = await locks.holders({ kind: 'resource', resource: runClaimResource(instance, run) })
  return holders.some((holder) => !holderIsDead(holder, probe))
}

/** Take the lane before the run so two run ids cannot read one lane at once. */
export async function claimRun(
  locks: MachineLocks,
  instance: string,
  lane: string,
  run: string,
): Promise<DaemonClaims> {
  const laneResult = await locks.acquire({ kind: 'resource', resource: laneClaimResource(instance, lane) })
  if (laneResult.kind === 'busy') {
    throw new Error(`Lane ${lane} is held by ${laneResult.holder.instance} (pid ${laneResult.holder.pid})`)
  }
  try {
    const runResult = await locks.acquire({ kind: 'resource', resource: lockName('run', instance, run) })
    if (runResult.kind === 'busy') {
      throw new Error(`Run ${run} is held by ${runResult.holder.instance} (pid ${runResult.holder.pid})`)
    }
    return {
      lane: laneResult.lock,
      run: runResult.lock,
      async release() {
        try {
          await runResult.lock.release()
        } finally {
          await laneResult.lock.release()
        }
      },
    }
  } catch (error) {
    await laneResult.lock.release()
    throw error
  }
}

/** Where an instance keeps its live-run record and its refusals: `$XDG_STATE_HOME/positronic/<instance>`. */
export type InstanceRecords = { readonly folder: string; readonly now: () => number }

/**
 * The run holding the instance claim. `named` is true for a run started by name
 * (`--run`); a record written before the field existed reads as named, so no
 * schedule stops a run it cannot place.
 */
export type LiveRun = {
  readonly run: string
  readonly lane: string
  readonly pid: number
  readonly token: string
  readonly since: number
  readonly named?: boolean
  readonly weeklyController?: boolean
}

/** A boot refused because another run holds the instance (F34). `live` is that run, when its record names it. */
export class InstanceBusy extends Error {
  constructor(message: string, readonly live: LiveRun | null, readonly holderPid: number) {
    super(message)
    this.name = 'InstanceBusy'
  }
}

/** How a claim treats a busy instance: `log` writes the refusal to `refused.jsonl`; `quiet` leaves that to the caller. */
export type InstanceClaimOptions = {
  readonly allowAlready?: boolean
  readonly named?: boolean
  readonly weeklyController?: boolean
  readonly refusal?: 'log' | 'quiet'
}

/** Refusals are kept to the latest few hundred lines; each is one JSON object. */
const REFUSALS_KEPT = 500

const liveRunIn = (text: string | null): LiveRun | null => {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as Partial<LiveRun>
    return typeof value.run === 'string' && typeof value.lane === 'string' && typeof value.token === 'string' ? value as LiveRun : null
  } catch { return null }
}

/** Append one refusal to the instance's `refused.jsonl`, keeping the latest few hundred. */
export async function logInstanceRefusal(
  locks: MachineLocks,
  records: InstanceRecords,
  entry: Readonly<Record<string, unknown>>,
): Promise<void> {
  await mkdir(records.folder, { recursive: true })
  const path = join(await realpath(records.folder), 'refused.jsonl')
  // The holder of the instance claim may still be running. Use a separate lock
  // for the entire read, retention and replacement, shared by both refusal paths.
  const resource = `daemon-refusals-${createHash('sha256').update(path).digest('hex')}`
  const taken = await locks.acquire({ kind: 'resource', resource }, { wait: 10_000, poll: 10 })
  if (taken.kind === 'busy') throw new Error('Timed out waiting to write the instance refusal log')
  try {
    const kept = ((await readText(path)) ?? '').split('\n').filter(Boolean).slice(-(REFUSALS_KEPT - 1))
    await replaceFile(path, `${[...kept, JSON.stringify(entry)].join('\n')}\n`)
  } finally {
    await taken.lock.release()
  }
}

/**
 * F34, "Two runs should not be able to be going at the same time".
 * One machine lock per instance, taken before the lane and released last. The
 * live run's id sits beside it in `live-run.json`, keyed by the lock's token,
 * so a refusal names the run that holds the instance; each refusal is logged to
 * `refused.jsonl`.
 */
export async function claimInstance(
  locks: MachineLocks,
  instance: string,
  lane: string,
  run: string,
  records: InstanceRecords,
  options: InstanceClaimOptions = {},
): Promise<HeldLock | AlreadyClaim> {
  const allowAlready = options.allowAlready ?? false
  await mkdir(records.folder, { recursive: true })
  const livePath = join(records.folder, 'live-run.json')
  const taken = await locks.acquire({ kind: 'resource', resource: instanceClaimResource(instance) })
  if (taken.kind === 'busy') {
    const recorded = liveRunIn(await readText(livePath).catch(() => null))
    const live = recorded?.token === taken.holder.token ? recorded : null
    if (allowAlready && live?.run === run && live.lane === lane) {
      const runClaim = await locks.acquire({ kind: 'resource', resource: runClaimResource(instance, run) })
      if (runClaim.kind === 'busy'
        && runClaim.holder.instance === taken.holder.instance
        && runClaim.holder.pid === taken.holder.pid
        && runClaim.holder.started === taken.holder.started) {
        return { kind: 'already', run, pid: taken.holder.pid }
      }
      if (runClaim.kind === 'held') await runClaim.lock.release()
    }
    if (options.refusal !== 'quiet') {
      await logInstanceRefusal(locks, records, {
        at: new Date(records.now()).toISOString(), refused: run, lane, why: 'instance-busy',
        liveRun: live?.run ?? null, liveLane: live?.lane ?? null, livePid: taken.holder.pid,
      })
    }
    const holder = live === null ? `a run under pid ${taken.holder.pid}` : `${live.run} (lane ${live.lane}, pid ${taken.holder.pid})`
    const advice = live?.weeklyController
      ? 'Stop the weekly controller before starting a lane'
      : 'Stop it with positronic stop --run, or wait for it to end'
    throw new InstanceBusy(
      `Instance ${instance} already runs ${holder}; one run at a time (F34). ${advice}`,
      live,
      taken.holder.pid,
    )
  }
  const lock = taken.lock
  try {
    const live: LiveRun = { run, lane, pid: lock.record.pid, token: lock.token, since: records.now(),
      named: options.named ?? true, ...(options.weeklyController ? { weeklyController: true } : {}) }
    await replaceFile(livePath, `${JSON.stringify(live)}\n`)
  } catch (error) {
    await lock.release()
    throw error
  }
  return {
    ...lock,
    heartbeat: () => lock.heartbeat(),
    async release() {
      if (liveRunIn(await readText(livePath).catch(() => null))?.token === lock.token) await rm(livePath, { force: true })
      return lock.release()
    },
  }
}

/**
 * A daemon session excludes rename before taking the instance, lane and run
 * claims. Sessions a controller owns (`shared`) skip the one-run-at-a-time
 * instance claim, so the weekly controller can drain earlier windows beside
 * the current one.
 */
export async function claimDaemon(
  locks: MachineLocks,
  claim: {
    readonly instance: string
    readonly lane: string
    readonly run: string
    readonly shared: boolean
    readonly validateInstance?: () => Promise<void>
    readonly allowAlready?: boolean
    /** Started by name (`--run`): no lane's boot may stop it. */
    readonly named?: boolean
    readonly refusal?: 'log' | 'quiet'
  },
  records: InstanceRecords,
): Promise<DaemonClaims | AlreadyClaim> {
  const activity = await claimDaemonActivity(locks, claim.instance)
  let held: HeldLock | undefined
  try {
    await claim.validateInstance?.()
    if (!claim.shared) {
      const result = await claimInstance(locks, claim.instance, claim.lane, claim.run, records, {
        ...(claim.allowAlready === undefined ? {} : { allowAlready: claim.allowAlready }),
        ...(claim.named === undefined ? {} : { named: claim.named }),
        ...(claim.refusal === undefined ? {} : { refusal: claim.refusal }),
      })
      if ('kind' in result) {
        await activity.release()
        return result
      }
      held = result
    }
    const claims = await claimRun(locks, claim.instance, claim.lane, claim.run)
    return {
      ...claims,
      async release() {
        try { await claims.release() } finally {
          try { await held?.release() } finally { await activity.release() }
        }
      },
    }
  } catch (error) {
    try { await held?.release() } finally { await activity.release() }
    throw error
  }
}
