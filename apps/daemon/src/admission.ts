import { placeStart } from '../../../packages/hosts/src/placement.js'
import type { Event, EventId, EventDraft, Instant, PoolHeldBy, Task } from '../../../packages/deciding/src/index.js'
import type { MachineLocks } from '../../../packages/locks/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { sourceId } from '../../../packages/deciding/src/index.js'
import { dirname } from 'node:path'
import { InstanceBusy, logInstanceRefusal } from './claim.js'
import type { InstanceRecords, LiveRun } from './claim.js'
import { eventFold } from './event-fold.js'
import { MIN_FREE_DISK_BYTES } from '../../cli/src/machine-guards.js'
import type { FreeDiskReader } from '../../cli/src/machine-guards.js'

export type AdmissionReading =
  | {
      readonly kind: 'reading'
      readonly percent: number
      readonly readAt: Instant
      readonly resetsAt?: Instant | null
      /** The limit and the window `percent` came from, when the pool's reader says. */
      readonly heldBy?: PoolHeldBy
      readonly window?: string
      readonly paceGap?: number | null
    }
  | { readonly kind: 'not-required' }
  /** `detail` is why a reader's answer was refused. */
  | { readonly kind: 'unavailable'; readonly detail?: string }

export type ActiveCapacity = {
  readonly poolChain: readonly string[]
  readonly family: string | null
}

/**
 * What the daemon saw on the disk this row would write to. `unreadable` means
 * the probe failed: a row that declares large output waits rather than guess.
 */
export type DiskObservation =
  | { readonly kind: 'free'; readonly freeBytes: bigint; readonly requiredBytes: bigint }
  | { readonly kind: 'unreadable' }

export type HostMemoryAdmission = {
  readonly host: string
  readonly ownerReserveGB: number
  readonly reading:
    | { readonly kind: 'reading'; readonly freeGB: number; readonly readAt: Instant }
    | { readonly kind: 'unavailable' }
}

export type HostPlacement = {
  readonly hosts: readonly HostMemoryAdmission[]
  /** A row-level pin is a hard constraint and never falls back to another host. */
  readonly pinnedHost?: string
  /** Host samples older than this are not usable. Defaults to one minute. */
  readonly maxReadingAgeMs?: number
}

export type HostPlacementResult =
  | { readonly kind: 'placed'; readonly host: string }
  | { readonly kind: 'unavailable' }

/** Choose the host with the most memory above its owner's reserve. */
export function placeOnHost(input: HostPlacement, now: Instant): HostPlacementResult {
  const maxAge = input.maxReadingAgeMs ?? 60_000
  const eligible = input.hosts.filter(({ reading, ownerReserveGB }) =>
    reading.kind === 'reading' && Number.isFinite(reading.freeGB) && reading.freeGB > ownerReserveGB &&
    Number.isFinite(ownerReserveGB) && ownerReserveGB >= 0 &&
    now >= reading.readAt && now - reading.readAt < maxAge,
  )
  // These samples report headroom above reserve and have no separate per-agent cost.
  const selected = placeStart(eligible.map(({ host, reading, ownerReserveGB }) => ({
    name: host, local: false, agents: 0, maxAgents: 1, reserveMiB: 0, agentNeedMiB: 0,
    reading: { kind: 'ok', freeMiB: reading.kind === 'reading' ? (reading.freeGB - ownerReserveGB) * 1024 : 0 },
  })), input.pinnedHost)
  return selected.kind === 'place' ? { kind: 'placed', host: selected.host } : { kind: 'unavailable' }
}

/** Measure free bytes where the row writes; a failed probe is `unreadable`, never zero or plenty. */
export async function observeDisk(measure: FreeDiskReader, path: string, requiredBytes = MIN_FREE_DISK_BYTES): Promise<DiskObservation> {
  // A directory the row has not made yet lives on its nearest existing parent's disk.
  for (let at = path; ; at = dirname(at)) {
    try {
      return { kind: 'free', freeBytes: await measure(at), requiredBytes }
    } catch (error) {
      const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
      if (!missing || dirname(at) === at) return { kind: 'unreadable' }
    }
  }
}

export type PoolAdmission = {
  readonly pool: string
  readonly concurrency: number
  readonly reading: AdmissionReading
  readonly ceilingPct: number
  /** A live usage-limit hold blocks every new row in this pool until its reset. */
  readonly limitedUntil?: Instant
}

export type AdmissionInput = {
  readonly task: Task
  readonly family: string | null
  readonly poolAdmissions: readonly PoolAdmission[]
  readonly active: readonly ActiveCapacity[]
  readonly familyLimit: number
  readonly totalLimit?: number
  readonly recordRefusal?: boolean
  /** Read only for a row that declares large output; ordinary rows never wait on the disk. */
  readonly disk?: DiskObservation
  /** Why Codex does not take the effort this start names; absent when it does. */
  readonly effortWhy?: string
  /** Why the selected runner cannot start on a named model. */
  readonly modelWhy?: string
  /** Omit to preserve local-only placement. */
  readonly hostPlacement?: HostPlacement
  readonly now: Instant
  readonly causedBy: EventId | null
  /** The log as one decision read it, for a caller that admits many rows; absent, the log is read here. */
  readonly priorEvents?: () => ReturnType<EventLog['events']>
}

export type AdmissionResult =
  | { readonly kind: 'admitted'; readonly host?: string }
  | { readonly kind: 'refused'; readonly why: string }

/** A figure older than this does not admit a row. */
export const MAX_READING_AGE_MS = 15 * 60_000
const FROM_ADMISSION = { kind: 'source', source: sourceId('daemon-admission') } as const

const lastRefusals = eventFold<Event, Map<string, Extract<Event, { kind: 'queue.rowRefused' }>>>(() => new Map(), (last, event) => {
  if (event.kind === 'queue.rowRefused') last.set(String(event.row), event)
})

/** Refuse before dispatch unless both the current budget and capacity allow the task. */
export async function admitStart(input: AdmissionInput, log: EventLog): Promise<AdmissionResult> {
  const placement = input.hostPlacement === undefined ? undefined : placeOnHost(input.hostPlacement, input.now)
  const refused = refusalFor(input, placement)
  if (refused === null) {
    return placement?.kind === 'placed' ? { kind: 'admitted', host: placement.host } : { kind: 'admitted' }
  }
  const { why: reason, ...facts } = typeof refused === 'string' ? { why: refused } : refused
  // A disk hold is transient and the gate holds the row; it is not a refusal for good.
  if (input.recordRefusal === false || reason.startsWith('disk-')) return { kind: 'refused', why: reason }

  const prior = await (input.priorEvents ?? (() => log.events()))()
  const latest = lastRefusals(prior).get(String(input.task.id))
  if (latest?.why === reason && latest.pool === facts.pool && latest.heldBy === facts.heldBy &&
    latest.window === facts.window && latest.detail === facts.detail) {
    return { kind: 'refused', why: reason }
  }

  const refusal: EventDraft = {
    kind: 'queue.rowRefused',
    row: input.task.id,
    why: reason,
    ...facts,
    at: input.now,
    origin: FROM_ADMISSION,
    causedBy: input.causedBy,
  }
  await log.append(refusal)
  return { kind: 'refused', why: reason }
}

/** A refusal that came from a pool's figure, with what the log says about it. */
type PoolRefusal = Pick<Extract<EventDraft, { readonly kind: 'queue.rowRefused' }>, 'why' | 'pool' | 'heldBy' | 'window' | 'detail'>

function spentPool({ pool, reading }: PoolAdmission): PoolRefusal {
  if (reading.kind !== 'reading') return { why: 'pool-budget-reached', pool }
  const { heldBy, window } = reading
  return { why: 'pool-budget-reached', pool, ...(heldBy === undefined ? {} : { heldBy }), ...(window === undefined ? {} : { window }) }
}

function refusalFor(input: AdmissionInput, placement: HostPlacementResult | undefined): string | PoolRefusal | null {
  // Name an invalid launch before checking the capacity it would consume.
  if (input.modelWhy !== undefined) return input.modelWhy
  if (input.effortWhy !== undefined) return input.effortWhy
  if (input.active.length >= (input.totalLimit ?? Number.MAX_SAFE_INTEGER)) return 'at-total-cap'
  for (const pool of input.poolAdmissions) {
    if (pool.limitedUntil !== undefined && input.now < pool.limitedUntil) return 'pool-usage-limited'
    if (pool.reading.kind === 'unavailable') {
      const { detail } = pool.reading
      return { why: 'pool-reading-unavailable', pool: pool.pool, ...(detail === undefined ? {} : { detail }) }
    }
    if (pool.reading.kind === 'reading') {
      if (input.now - pool.reading.readAt > MAX_READING_AGE_MS) return { why: 'pool-reading-stale', pool: pool.pool }
      if (pool.reading.percent >= pool.ceilingPct) return spentPool(pool)
    }
    if (input.active.filter((entry) => entry.poolChain.includes(pool.pool)).length >= pool.concurrency) {
      return 'at-the-pool-cap'
    }
  }
  if (input.task.largeOutput === true && input.disk !== undefined) {
    if (input.disk.kind === 'unreadable') return 'disk-unreadable'
    if (input.disk.freeBytes < input.disk.requiredBytes) return 'disk-low'
  }
  if (placement?.kind === 'unavailable') {
    return input.hostPlacement?.pinnedHost === undefined ? 'host-memory-unavailable' : 'pinned-host-unavailable'
  }
  if (input.family === null && input.familyLimit === 0) return 'model-family-unresolved'
  if (input.family !== null && input.active.filter((entry) =>
    entry.family === input.family && input.poolAdmissions.some((pool) => entry.poolChain.includes(pool.pool)),
  ).length >= input.familyLimit) {
    return 'at-the-family-cap'
  }
  return null
}

/** A lane with no deadline waits this long for an earlier run to let go, as core's `MAX_LIFE_UNBOUNDED`. */
export const MAKE_WAY_UNBOUNDED_MS = 24 * 60 * 60_000
/** How often a waiting boot asks for the instance again. */
export const MAKE_WAY_POLL_MS = 1_000

export type MakeWayInput<Claimed> = {
  /** Take this boot's claims; `quiet` leaves a busy instance out of `refused.jsonl`. */
  readonly claim: (refusal: 'log' | 'quiet') => Promise<Claimed>
  readonly lane: string
  readonly run: string
  /** Started by name (`--run`), or a session a controller owns: this boot stops nothing. */
  readonly named: boolean
  /** This run's own deadline; past it the run could start nothing anyway. `null` waits `MAKE_WAY_UNBOUNDED_MS`. */
  readonly deadline: Instant | null
  /** Send `run` a stop from the schedule through `positronic`'s one control writer; resolves to the file written. */
  readonly sendStop: (run: string, now: number) => Promise<string>
  readonly locks: MachineLocks
  readonly records: InstanceRecords
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  readonly pollMs?: number
}

/** A run this lane's boot may stop: another lane's own run, not one a person started by name. */
const mayStop = (live: LiveRun | null, run: string): live is LiveRun =>
  live !== null && live.named === false && live.run !== run

/**
 * **a lane's boot stops an earlier lane's run rather than
 * be refused by it.**
 *
 * Core's `2026-10-02-noon` was still live at 12:05 AM, every row refused since
 * 1:29 PM, and the midnight job was refused by the claim it held; the night ran
 * only after a stop by hand. Here the boot of a lane's own run that finds
 * another lane's own run holding the instance (F34) writes that run a `stop`
 * control file with `schedule` as its origin, the file `positronic stop` would
 * write. The stop takes the ordinary road: what is running settles, the run
 * reports and ends, and its own process releases its own claims. This boot only
 * asks for the instance again until it is free, then claims as any boot does.
 * It never takes or releases a claim it does not hold.
 *
 * **Only a lane's own run, and only from a lane's own boot.** A run started by
 * name ends only when somebody says stop, so a schedule does not stop it, and a
 * boot by name stops nothing; both are refused exactly as before.
 *
 * **The wait ends at this run's deadline**, or after `MAKE_WAY_UNBOUNDED_MS`
 * for a run with none. A run that has not let go by then is refused and logged,
 * naming the stop it was sent. If some other run takes the instance while this
 * waits, the ordinary refusal stands.
 */
export async function makeWay<Claimed>(input: MakeWayInput<Claimed>): Promise<Claimed> {
  let first: InstanceBusy
  try {
    return await input.claim(input.named ? 'log' : 'quiet')
  } catch (error) {
    if (input.named || !(error instanceof InstanceBusy)) throw error
    first = error
  }
  const held = first.live
  if (!mayStop(held, input.run)) return input.claim('log')

  const fired = input.now()
  const path = await input.sendStop(held.run, fired)

  const by = input.deadline === null ? fired + MAKE_WAY_UNBOUNDED_MS : Number(input.deadline)
  for (;;) {
    await input.sleep(input.pollMs ?? MAKE_WAY_POLL_MS)
    try {
      return await input.claim('quiet')
    } catch (error) {
      if (!(error instanceof InstanceBusy)) throw error
      if (error.live?.token !== held.token) return input.claim('log')
      const now = input.now()
      if (now < by) continue
      await logInstanceRefusal(input.locks, input.records, {
        at: new Date(now).toISOString(), refused: input.run, lane: input.lane, why: 'instance-busy-after-stop',
        liveRun: held.run, liveLane: held.lane, livePid: error.holderPid, stop: path,
      })
      throw new InstanceBusy(
        `${held.run} (lane ${held.lane}, pid ${String(error.holderPid)}) still holds the instance, though the ${input.lane} lane ` +
        `fired at ${new Date(fired).toISOString()} and wrote it a stop at ${path}. It did not let go by ` +
        `${new Date(by).toISOString()}, so ${input.run} is not starting.`,
        error.live,
        error.holderPid,
      )
    }
  }
}
