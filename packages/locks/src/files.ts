/**
 * The file rules every lock lives by.
 *
 * - **A hard link is the take.** The record is written whole to a draft, then
 *   linked to the lock path, which fails if anything is there. No reader ever
 *   sees half a record.
 * - **A dead holder is removed under a takeover lock.** Two engines that both
 *   find one dead holder must not both remove it: the second would remove the
 *   first one's fresh lock. So removal happens only while holding
 *   `<path>.takeover`, which is taken by the same rule, one level down.
 * - **Release and heartbeat check the token first.** A holder only ever
 *   touches its own file.
 */

import { rm } from 'node:fs/promises'
import { basename } from 'node:path'

import { RecordUnreadable, createFile, readText, replaceFile } from '@positronic/runtime'

import { LockFormatRefused, LockTakeoverExhausted } from './errors.js'
import type { ProcessProbe } from './holder.js'
import { holderIsDead } from './holder.js'
import type { Holder, LockRecord } from './record.js'
import { LOCK_FORMAT, parseLock, serializeLock } from './record.js'

/** How the file rules reach a probe and a fresh holder stamp. */
export type LockContext = {
  readonly probe: ProcessProbe
  readonly canCheckHolder?: (record: LockRecord) => boolean
  /** This engine's holder fields with a fresh token. */
  readonly stamp: () => Holder
}

/** Deep enough for a crash inside a takeover inside a takeover. */
const TAKEOVER_LEVELS = 3

export type Seen = { readonly raw: string; readonly record: LockRecord }

export type Taking =
  | { readonly kind: 'taken'; readonly cleared: readonly LockRecord[] }
  | { readonly kind: 'busy'; readonly holder: LockRecord }

export type Released = 'released' | 'absent' | 'held-by-another'

/**
 * Put `body` at `path` only if nothing is there. The repository layer drafts
 * it beside the lock and hard-links it into place.
 */
export const publish = createFile

export const readRaw = async (path: string): Promise<string | null> => {
  try {
    return await readText(path)
  } catch (thrown: unknown) {
    /** The old repo lock was a directory made by `mkdir`. */
    if (thrown instanceof RecordUnreadable && thrown.code === 'EISDIR') {
      throw new LockFormatRefused(path, 'a directory', LOCK_FORMAT)
    }
    throw thrown
  }
}

/** What is at `path`, or `null`. Any other format raises; it is never free. */
export const readAt = async (path: string): Promise<Seen | null> => {
  const raw = await readRaw(path)
  return raw === null ? null : { raw, record: parseLock(path, raw) }
}

/** Remove the file at `path` only if it carries `token`. */
export const releaseIfToken = async (path: string, token: string): Promise<Released> => {
  const seen = await readAt(path)
  if (seen === null) return 'absent'
  if (seen.record.token !== token) return 'held-by-another'
  await rm(path, { force: true })
  return 'released'
}

/** Write a new heartbeat into a lock this process holds. `false` if it is not ours. */
export const beat = async (path: string, token: string, at: number): Promise<boolean> => {
  const seen = await readAt(path)
  if (seen === null || seen.record.token !== token) return false
  await replaceFile(path, serializeLock({ ...seen.record, heartbeat: at }))
  return true
}

/**
 * Take `path` for `record`, displacing a dead holder. A live holder refuses,
 * and so does a live engine midway through its own takeover.
 */
export const takeExclusive = async (
  path: string,
  record: LockRecord,
  ctx: LockContext,
  level = 0,
): Promise<Taking> => {
  const body = serializeLock(record)
  const cleared: LockRecord[] = []
  for (;;) {
    if (await publish(path, body)) return { kind: 'taken', cleared }
    const seen = await readAt(path)
    if (seen === null) continue
    if (!isStale(seen.record, ctx)) return { kind: 'busy', holder: seen.record }
    const displaced = await displaceDead(path, seen, ctx, level)
    if (displaced.kind === 'busy') return displaced
    if (displaced.removed) cleared.push(seen.record)
  }
}

/** Judges a holder stale on what its record says, beside the pid rule. */
export type Stale = (record: LockRecord) => boolean

/** PIDs and boot times can only prove death on the machine that recorded them. */
export const isStale = (record: LockRecord, ctx: LockContext, stale?: Stale): boolean =>
  ctx.canCheckHolder?.(record) !== false && (holderIsDead(record, ctx.probe) || stale?.(record) === true)

/**
 * Remove the file at `path` if its holder is dead, or `stale` names it. What
 * was removed, or nothing. Either way the removal goes through the takeover
 * lock, so a fresh lock taken meanwhile is never the one removed.
 */
export const clearIfDead = async (
  path: string,
  ctx: LockContext,
  stale?: Stale,
): Promise<readonly LockRecord[]> => {
  const seen = await readAt(path)
  if (seen === null) return []
  if (!isStale(seen.record, ctx, stale)) return []
  const displaced = await displaceDead(path, seen, ctx, 0)
  return displaced.kind === 'done' && displaced.removed ? [seen.record] : []
}

type Displaced =
  | { readonly kind: 'done'; readonly removed: boolean }
  | { readonly kind: 'busy'; readonly holder: LockRecord }

/**
 * Remove `dead` from `path` while holding `<path>.takeover`. Nothing replaces
 * a dead holder's file except a takeover holder, so if the bytes still match
 * under the takeover lock, they are still the dead holder's.
 */
const displaceDead = async (
  path: string,
  dead: Seen,
  ctx: LockContext,
  level: number,
): Promise<Displaced> => {
  if (level >= TAKEOVER_LEVELS) throw new LockTakeoverExhausted(path)
  const takeoverPath = `${path}.takeover`
  const takeover: LockRecord = { kind: 'takeover', of: basename(path), format: LOCK_FORMAT, ...ctx.stamp() }
  const taking = await takeExclusive(takeoverPath, takeover, ctx, level + 1)
  if (taking.kind === 'busy') return taking
  try {
    const now = await readRaw(path)
    if (now !== dead.raw) return { kind: 'done', removed: false }
    await rm(path, { force: true })
    return { kind: 'done', removed: true }
  } finally {
    await releaseIfToken(takeoverPath, takeover.token)
  }
}
