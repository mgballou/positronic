/**
 * One engine's view of the machine's locks (ADR 0018, proposal 007 B).
 *
 * Every engine on the machine, of every instance, reads and writes the same
 * folder. A take draws a fresh holder token; only a caller with that token
 * releases or heartbeats the lock. A holder is dead when its process id is
 * gone or names a process that started at another time, and a dead holder's
 * lock is cleared on the next take. The heartbeat is recorded for readers and
 * never clears a lock on its own: a slow holder is not a dead one.
 */

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import type { LockContext, Released, Stale, Taking } from './files.js'
import { beat, clearIfDead, readAt, releaseIfToken, takeExclusive } from './files.js'
import type { ProcessProbe } from './holder.js'
import { ownProcessHolder, systemProbe } from './holder.js'
import {
  REPO_FILE,
  defaultLocksRoot,
  normalizeSubPath,
  repoFolder,
  repoIdentity,
  resourceFile,
  subFile,
} from './layout.js'
import type { Holder, LockRecord } from './record.js'
import { LOCK_FORMAT } from './record.js'
import { clearRepoDead, listRepoLocks, takeRepoScope } from './repo-scope.js'

export type LockTarget =
  | { readonly kind: 'repo'; readonly repo: string }
  | { readonly kind: 'sub'; readonly repo: string; readonly paths: readonly string[] }
  | { readonly kind: 'resource'; readonly resource: string }

export type MachineLocksOptions = {
  /** The instance this engine belongs to, recorded on every lock it takes. */
  readonly instance: string
  /** The lock folder. `$XDG_STATE_HOME/positronic/machine/locks` when left out. */
  readonly root?: string
  readonly probe?: ProcessProbe
  /** Whether this engine can judge the holder by its PID or boot. Defaults to every holder. */
  readonly canCheckHolder?: (record: LockRecord) => boolean
  /** Epoch ms for the `acquired` and `heartbeat` fields. */
  readonly now?: () => number
}

export type AcquireOptions = {
  /** How long to keep asking while another engine holds it, ms. 0: ask once. */
  readonly wait?: number
  readonly poll?: number
}

export type HeldLock = {
  readonly path: string
  readonly token: string
  readonly record: LockRecord
  /** `false` when the file there is no longer this holder's. */
  heartbeat(): Promise<boolean>
  /** Safe to call twice: the second answers `absent`. */
  release(): Promise<Released>
}

export type Acquired =
  | { readonly kind: 'held'; readonly lock: HeldLock; readonly cleared: readonly LockRecord[] }
  | { readonly kind: 'busy'; readonly holder: LockRecord }

export type MachineLocks = {
  readonly root: string
  readonly instance: string
  acquire(target: LockTarget, options?: AcquireOptions): Promise<Acquired>
  /** Release the lock at `path` if `token` holds it; another holder's lock is left alone. */
  release(path: string, token: string): Promise<Released>
  heartbeat(path: string, token: string): Promise<boolean>
  /** The locks on a target as they stand, live or dead. */
  holders(target: LockTarget): Promise<readonly LockRecord[]>
  /**
   * Remove the target's dead holders, and those `stale` names, under the same takeover or gate lock a take
   * uses, so a lock taken meanwhile is never removed. What was removed.
   */
  clearDead(target: LockTarget, stale?: Stale): Promise<readonly LockRecord[]>
}

type Placed = { readonly path: string; readonly record: LockRecord }

/** The record a take writes, and the file it goes to. */
const place = (root: string, target: LockTarget, holder: Holder): Placed => {
  if (target.kind === 'resource') {
    const record: LockRecord = { kind: 'resource', resource: target.resource, format: LOCK_FORMAT, ...holder }
    return { path: resourceFile(root, target.resource), record }
  }
  const repo = repoIdentity(target.repo)
  const folder = repoFolder(root, repo)
  if (target.kind === 'repo') {
    return { path: join(folder, REPO_FILE), record: { kind: 'repo', repo, format: LOCK_FORMAT, ...holder } }
  }
  const paths = [...new Set(target.paths.map(normalizeSubPath))].sort()
  const record: LockRecord = { kind: 'sub', repo, paths, format: LOCK_FORMAT, ...holder }
  return { path: join(folder, subFile(holder.token)), record }
}

const takeOnce = async (root: string, target: LockTarget, ctx: LockContext): Promise<Placed & Taking> => {
  const placed = place(root, target, ctx.stamp())
  const { path, record } = placed
  if (record.kind !== 'repo' && record.kind !== 'sub') {
    await mkdir(dirname(path), { recursive: true })
    return { ...placed, ...(await takeExclusive(path, record, ctx)) }
  }
  return { ...placed, ...(await takeRepoScope(dirname(path), path, record, ctx)) }
}

const holdersOf = async (root: string, target: LockTarget): Promise<readonly LockRecord[]> => {
  if (target.kind === 'resource') {
    const seen = await readAt(resourceFile(root, target.resource))
    return seen === null ? [] : [seen.record]
  }
  const listed = await listRepoLocks(repoFolder(root, repoIdentity(target.repo)))
  return listed.map((l) => l.record)
}

const clearDeadOf = async (
  root: string,
  target: LockTarget,
  ctx: LockContext,
  stale?: Stale,
): Promise<readonly LockRecord[]> => {
  if (target.kind === 'resource') return clearIfDead(resourceFile(root, target.resource), ctx, stale)
  const repo = repoIdentity(target.repo)
  const cleared = await clearRepoDead(repoFolder(root, repo), repo, ctx, stale)
  return 'kind' in cleared ? [] : cleared
}

export const machineLocks = (options: MachineLocksOptions): MachineLocks => {
  if (options.instance.length === 0) throw new Error('machineLocks: an instance name is required')
  const root = options.root ?? defaultLocksRoot()
  const now = options.now ?? Date.now
  const probe = options.probe ?? systemProbe
  const owner = ownProcessHolder(probe)
  const ctx: LockContext = {
    probe,
    ...(options.canCheckHolder === undefined ? {} : { canCheckHolder: options.canCheckHolder }),
    stamp: () => {
      const at = now()
      return { token: randomUUID(), ...owner, instance: options.instance, acquired: at, heartbeat: at }
    },
  }
  const release = (path: string, token: string): Promise<Released> => releaseIfToken(path, token)
  const heartbeat = (path: string, token: string): Promise<boolean> => beat(path, token, now())

  const acquire = async (target: LockTarget, opts: AcquireOptions = {}): Promise<Acquired> => {
    const deadline = Date.now() + (opts.wait ?? 0)
    for (;;) {
      const took = await takeOnce(root, target, ctx)
      if (took.kind === 'taken') {
        const { path, record } = took
        const lock: HeldLock = {
          path,
          token: record.token,
          record,
          heartbeat: () => heartbeat(path, record.token),
          release: () => release(path, record.token),
        }
        return { kind: 'held', lock, cleared: took.cleared }
      }
      if (Date.now() >= deadline) return { kind: 'busy', holder: took.holder }
      await sleep(opts.poll ?? 50)
    }
  }

  return {
    root,
    instance: options.instance,
    acquire,
    release,
    heartbeat,
    holders: (target) => holdersOf(root, target),
    clearDead: (target, stale) => clearDeadOf(root, target, ctx, stale),
  }
}
