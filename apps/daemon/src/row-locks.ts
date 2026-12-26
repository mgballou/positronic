import { createHash } from 'node:crypto'
import { homedir, hostname, uptime } from 'node:os'

import { instant, queueView, ruleId, runId, taskId } from '../../../packages/deciding/src/index.js'
import type { EventDraft, Instant, RunState, Task } from '../../../packages/deciding/src/index.js'
import { SAME_START_WITHIN, defaultLocksRoot, machineId, machineLocks, modelServerLocksRoot } from '../../../packages/locks/src/index.js'
import type { HeldLock, LockRecord, LockTarget, MachineLocks } from '../../../packages/locks/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { MODEL_SERVER_HOLD, isLocalModelServerLock, modelServerLock } from './model-server.js'

/**
 * a row's `lock` holds across every lane on the machine, not only within one decide pass.
 *
 * Each distinct lock string maps to one machine lock, `{ kind: 'resource', resource: 'row-<lock>' }`, matched
 * by exact string as the core did. The daemon takes it before it starts the row, appends `lock.taken` once the
 * row runs, and releases it when the row ends. A start that finds it held by another run leaves the row queued
 * and appends `lock.elsewhere` naming that run, so `decide` refuses the row `lock-held` until the holder lets go.
 *
 * The take records `instance: "<run>/<task>#boot=<ms>"`, because a machine lock names no task and
 * `lock.elsewhere` must, and because a claim must say which boot of the machine took it. A dead holder (its pid
 * gone, or another start time) is cleared by the next take, as `@positronic/locks` does.
 *
 * A claim taken in another boot is stale whatever its pid answers. After a reboot a pid
 * names a stranger, and `ps` may not give its start time, which `@positronic/locks` reads as alive. Before any
 * take or read, such a claim is removed under the lock's takeover file, as a dead holder's is, and named on
 * stderr. The boot is the machine's boot time, `Date.now() - os.uptime()`, as assistant-core's `bootedAt()`
 * reads it; two readings within `SAME_START_WITHIN` are one boot. A claim with no boot (an older daemon's) is
 * judged on its pid as before, and one that names a later boot than this one can only come from a clock error,
 * so it is kept.
 *
 * Not done here: the root of an injected `locks` object. The root comes from `defaultLocksRoot` on the process
 * environment, as `boot` builds its own; wiring `boot`'s `locks` through, and calling `releaseRowLocks` from
 * `session.close()`, belong in `main.ts`.
 */

/** What these functions need of the daemon's task runtime. */
export type RowLockRuntime = {
  readonly now: () => number
  readonly replay: () => Promise<RunState>
  readonly append: (event: EventDraft) => Promise<unknown>
}

export type RowLockTake = { readonly kind: 'unlocked' } | { readonly kind: 'held' } | { readonly kind: 'elsewhere' }

type Elsewhere = Extract<EventDraft, { readonly kind: 'lock.elsewhere' }>['holds'][number]

type Session = {
  /** The machine locks this daemon holds, by task. */
  readonly held: Map<string, { readonly lock: string; readonly hold: HeldLock }>
  /** The model server locks its `pi` rows hold, by task (model-server.ts). */
  readonly servers: Map<string, HeldLock>
}

const sessions = new WeakMap<object, Session>()

const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const

const RESOURCE_PREFIX = 'resource:'
const RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** The machine-lock name for a row's lock string. A name the folder cannot hold is hashed, never merged. */
export function rowLockResource(lock: string): string {
  const named = lock.startsWith(RESOURCE_PREFIX)
  const name = named ? lock.slice(RESOURCE_PREFIX.length) : `row-${lock}`
  if (RESOURCE_NAME.test(name)) return name
  return `${named ? 'resource' : 'row'}-h-${createHash('sha256').update(lock).digest('hex').slice(0, 32)}`
}

const targetOf = (lock: string): Extract<LockTarget, { readonly kind: 'resource' }> =>
  ({ kind: 'resource', resource: rowLockResource(lock) })

const locksFor = (instance: string): MachineLocks =>
  machineLocks({ instance, root: defaultLocksRoot(process.env, process.env['HOME'] ?? homedir()) })

/** `<host>+<machine id>:` before the label of a claim on a server other machines reach, or `<host>:` with no id. */
const CLAIM_HOST = /^([^:+]*)(?:\+([^:]+))?:/

const claimHost = (id: string | null): string =>
  `${encodeURIComponent(hostname())}${id === null ? '' : `+${id}`}:`

/**
 * The label of a claim this machine took, or `null` for another machine's. The machine id decides, so a claim
 * outlives a host rename as this machine's own. The hostname decides only when either side has no id.
 */
const claimedHere = (own: string | null) => (instance: string): string | null => {
  const match = CLAIM_HOST.exec(instance)
  if (match === null) return null
  const [prefix, host, id] = match
  const here = id !== undefined && own !== null ? id === own : host === encodeURIComponent(hostname())
  return here ? instance.slice(prefix.length) : null
}

const serverLocksFor = async (instance: string, lock: string) => {
  const root = defaultLocksRoot(process.env, process.env['HOME'] ?? homedir())
  if (isLocalModelServerLock(lock)) {
    return { locks: machineLocks({ instance, root: modelServerLocksRoot(root) }), labelHere: (claim: string) => claim }
  }
  const id = await machineId()
  const labelHere = claimedHere(id)
  const locks = machineLocks({
    instance: `${claimHost(id)}${instance}`, root: modelServerLocksRoot(root, null),
    canCheckHolder: (record) => labelHere(record.instance) !== null,
  })
  return { locks, labelHere }
}

const sessionOf = (runtime: object): Session => {
  const known = sessions.get(runtime)
  if (known !== undefined) return known
  const created: Session = { held: new Map(), servers: new Map() }
  sessions.set(runtime, created)
  return created
}

/** When this machine last booted, epoch ms. Two readings within `SAME_START_WITHIN` are one boot. */
export const bootedAt = (): number => Math.round(Date.now() - uptime() * 1000)

const BOOT = /#boot=(\d+)$/

const labelOf = (run: string, task: string): string => `${run}/${task}#boot=${bootedAt()}`

/** A claim's label and the boot it was taken in; `null` for a claim that names no boot. */
export function claimBoot(instance: string): { readonly label: string; readonly boot: number | null } {
  const match = BOOT.exec(instance)
  return match === null
    ? { label: instance, boot: null }
    : { label: instance.slice(0, match.index), boot: Number(match[1]) }
}

/** The run and task a lock record names; a record from another tool names only a run. */
function holderOf(record: LockRecord, fallback: Task['id']): { readonly run: string; readonly task: string } {
  const { label } = claimBoot(record.instance)
  const at = label.lastIndexOf('/')
  return at > 0 && at < label.length - 1
    ? { run: label.slice(0, at), task: label.slice(at + 1) }
    : { run: label, task: String(fallback) }
}

/** Whether a claim names a boot of the machine earlier than `now`, the boot this process runs in. */
const fromEarlierBoot = (now: number) => (record: LockRecord): boolean => {
  const { boot } = claimBoot(record.instance)
  return boot !== null && boot < now - SAME_START_WITHIN
}

/**
 * Clear the claim on `target` if its holder is dead or an earlier boot of the machine took it, and name on stderr
 * each claim cleared for its boot. `clearDead` removes the claim under the lock's takeover file and only if its
 * bytes are unchanged there, so when two daemons find one stale claim, the second never removes the fresh claim
 * the first has just taken.
 */
async function clearStaleClaim(locks: MachineLocks, target: Extract<LockTarget, { readonly kind: 'resource' }>): Promise<void> {
  const now = bootedAt()
  const earlier = fromEarlierBoot(now)
  for (const record of await locks.clearDead(target, earlier)) {
    if (!earlier(record)) continue
    const { label, boot } = claimBoot(record.instance)
    process.stderr.write(
      `positronic: released row lock ${target.resource} held by ${label} (pid ${record.pid}) from boot ${new Date(boot ?? 0).toISOString()}; this boot ${new Date(now).toISOString()}\n`,
    )
  }
}

const keyOf = (holds: readonly Elsewhere[]): string =>
  JSON.stringify([...holds].map((hold) => [String(hold.lock), String(hold.task), String(hold.run)])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))

const othersIn = (state: RunState): Elsewhere[] =>
  state.locks.flatMap((hold) => hold.run === undefined ? [] : [{ lock: hold.lock, task: hold.by, run: hold.run }])

async function recordElsewhere(runtime: RowLockRuntime, state: RunState, holds: readonly Elsewhere[]): Promise<void> {
  if (keyOf(holds) === keyOf(othersIn(state))) return
  await runtime.append({ at: instant(runtime.now()), kind: 'lock.elsewhere', holds })
}

/**
 * Take the machine lock for a row about to start. `elsewhere` means another run holds it: the row stays
 * queued, nothing starts, and `lock.elsewhere` says whose lock it is, once per change.
 */
export async function takeRowLock(runtime: RowLockRuntime, task: Task): Promise<RowLockTake> {
  if (task.lock === null) return { kind: 'unlocked' }
  const state = await runtime.replay()
  if (state.runId === null) return { kind: 'unlocked' }
  const session = sessionOf(runtime)
  const name = String(task.id)
  if (session.held.has(name)) return { kind: 'held' }
  const run = String(state.runId)
  const locks = locksFor(labelOf(run, name))
  const target = targetOf(String(task.lock))
  await clearStaleClaim(locks, target)
  const got = await locks.acquire(target)
  if (got.kind === 'held') {
    session.held.set(name, { lock: String(task.lock), hold: got.lock })
    return { kind: 'held' }
  }
  const holder = holderOf(got.holder, task.id)
  const others = othersIn(state).filter((hold) => hold.lock !== task.lock)
  await recordElsewhere(runtime, state, [...others, { lock: task.lock, task: taskId(holder.task), run: runId(holder.run) }])
  return { kind: 'elsewhere' }
}

/**
 * Take the model server `lock` for a row, if it needs one. False when another pane has it, and the row
 * stays queued.
 */
export async function takeServerLock(runtime: RowLockRuntime, task: Task['id'], lock: string | null): Promise<boolean> {
  const session = sessionOf(runtime)
  const name = String(task)
  if (lock === null || session.servers.has(name)) return true
  const state = await runtime.replay()
  if (state.runId === null) return true
  const { locks } = await serverLocksFor(labelOf(String(state.runId), name), lock)
  const target = targetOf(lock)
  await clearStaleClaim(locks, target)
  const got = await locks.acquire(target)
  if (got.kind !== 'held') return false
  session.servers.set(name, got.lock)
  return true
}

/** Hold a row that another pane's model server kept from starting, so it takes no seat while it waits. */
export async function holdForServer(runtime: RowLockRuntime, task: Task, lock: string): Promise<void> {
  const state = await runtime.replay()
  if (state.heldRows?.some((row) => row.task === task.id)) return
  await runtime.append({
    at: instant(runtime.now()), kind: 'task.held', task: task.id, cwd: String(task.cwd ?? ''), file: lock,
    why: MODEL_SERVER_HOLD, origin, causedBy: null,
  })
}

/**
 * Whether another pane has the server `lock`. This daemon's claim is going when it is for `row`, or for a row
 * this run started, and that row no longer runs. Two instances can share a run id, so the run alone is not ours.
 */
async function serverTaken(
  run: string, lock: string, rows: { readonly started: ReadonlySet<string>; readonly running: ReadonlySet<string> }, row: Task['id'],
): Promise<boolean> {
  const { locks, labelHere } = await serverLocksFor(run, lock)
  const target = targetOf(lock)
  await clearStaleClaim(locks, target)
  const [record] = await locks.holders(target)
  if (record === undefined) return false
  const label = labelHere(record.instance)
  if (label === null) return true
  const holder = holderOf({ ...record, instance: label }, row)
  const ours = record.pid === process.pid && holder.run === run &&
    (holder.task === String(row) || rows.started.has(holder.task))
  return !ours || rows.running.has(holder.task)
}

/**
 * Hold each unstarted `pi` row while another pane has its model server, so it takes no seat from the
 * rows behind it, and lift the hold once the server is free. A held row waits on the lock its hold names:
 * a row that fell back to `pi` was held at its start, and its first runner names no server. The start
 * still takes the lock: this gate only keeps the seat. Returns whether the log changed.
 */
export async function gateModelServerRows(input: {
  readonly state: RunState
  readonly log: EventLog
  readonly now: Instant
}): Promise<boolean> {
  const { state, log, now } = input
  if (state.runId === null) return false
  const run = String(state.runId)
  const holds = new Map((state.heldRows ?? []).map((row) => [String(row.task), row]))
  const rows = { started: new Set(state.started.map(String)), running: new Set(state.running.map((row) => String(row.task.id))) }
  const waiting = queueView(state).flatMap((q) => q.kind === 'pending' && !state.started.includes(q.task.id) ? [q.task] : [])
  const base = { at: now, origin, causedBy: state.recent.at(-1)?.id ?? null }
  let changed = false
  for (const task of waiting) {
    const hold = holds.get(String(task.id))
    if (hold !== undefined && hold.why !== MODEL_SERVER_HOLD) continue
    const lock = hold?.file ?? modelServerLock(task, state, 0)
    const taken = lock !== null && await serverTaken(run, lock, rows, task.id)
    if (taken === (hold !== undefined)) continue
    await log.append(taken
      ? { ...base, kind: 'task.held', task: task.id, cwd: String(task.cwd ?? ''), file: lock, why: MODEL_SERVER_HOLD }
      : { ...base, kind: 'task.unheld', task: task.id })
    changed = true
  }
  return changed
}

/**
 * After a start attempt: a row that runs gets `lock.taken`; a row that did not start gives the machine lock back,
 * so a failed start never holds a lock for a row no pane runs.
 */
export async function settleRowLockAfterStart(runtime: RowLockRuntime, task: Task): Promise<void> {
  const state = await runtime.replay()
  if (state.runId === null) return
  if (!state.running.some((row) => row.task.id === task.id)) {
    await releaseRowLock(runtime, task.id)
    return
  }
  if (task.lock === null) return
  if (state.locks.some((hold) => hold.run === undefined && hold.lock === task.lock && hold.by === task.id)) return
  await runtime.append({ at: instant(runtime.now()), kind: 'lock.taken', lock: task.lock, task: task.id, origin, causedBy: null })
}

/** Give back the machine locks a task holds, if this daemon holds any. The log is the caller's to write. */
export async function releaseRowLock(runtime: object, task: Task['id']): Promise<void> {
  const session = sessions.get(runtime)
  if (session === undefined) return
  const name = String(task)
  const row = session.held.get(name)
  const server = session.servers.get(name)
  session.held.delete(name)
  session.servers.delete(name)
  await row?.hold.release()
  await server?.release()
}

/** The tasks this daemon holds a machine lock for. */
const holding = (session: Session): readonly string[] => [...new Set([...session.held.keys(), ...session.servers.keys()])]

/** Give back every machine lock this daemon holds, for a session that closes while rows still run. */
export async function releaseRowLocks(runtime: object): Promise<void> {
  const session = sessions.get(runtime)
  if (session === undefined) return
  for (const task of holding(session)) await releaseRowLock(runtime, taskId(task))
}

/**
 * Bring the machine locks and the log into line, once per tick, before `decide` and again before dispatch:
 *
 * - a hold the log records for a row that no longer runs (a done sentinel, a closed pane, a death while the daemon
 *   was down) is released: the machine lock, then `lock.released` if the log still carries it;
 * - a hold the log records for a row that still runs, with no machine lock in this process (a restart), is taken
 *   again; when another process holds it the log's word stands and nothing changes;
 * - the holds other runs were seen with are read again, so a holder that let go, or died, stops blocking.
 */
export async function reconcileRowLocks(runtime: RowLockRuntime): Promise<void> {
  const state = await runtime.replay()
  if (state.runId === null) return
  const run = String(state.runId)
  const session = sessionOf(runtime)
  const running = new Set(state.running.map((row) => String(row.task.id)))

  for (const name of holding(session)) {
    if (!running.has(name)) await releaseRowLock(runtime, taskId(name))
  }
  // A `pi` pane that outlived its daemon still has its server.
  for (const row of state.running) {
    await takeServerLock(runtime, row.task.id, modelServerLock(row.task, state, row.chainIndex ?? 0))
  }

  for (const hold of state.locks.filter((item) => item.run === undefined)) {
    const name = String(hold.by)
    if (running.has(name)) {
      if (session.held.has(name)) continue
      const locks = locksFor(labelOf(run, name))
      const target = targetOf(String(hold.lock))
      await clearStaleClaim(locks, target)
      const got = await locks.acquire(target)
      if (got.kind === 'held') session.held.set(name, { lock: String(hold.lock), hold: got.lock })
      continue
    }
    const locks = locksFor(labelOf(run, name))
    await clearStaleClaim(locks, targetOf(String(hold.lock)))
    await runtime.append({ at: instant(runtime.now()), kind: 'lock.released', lock: hold.lock, task: hold.by, origin, causedBy: null })
  }

  const others = othersIn(state)
  if (others.length === 0) return
  const reader = locksFor(run)
  const now: Elsewhere[] = []
  for (const other of others) {
    const target = targetOf(String(other.lock))
    await clearStaleClaim(reader, target)
    const [record] = await reader.holders(target)
    if (record === undefined) continue
    const holder = holderOf(record, other.task)
    if (holder.run === run) continue
    now.push({ lock: other.lock, task: taskId(holder.task), run: runId(holder.run) })
  }
  await recordElsewhere(runtime, state, now)
}
