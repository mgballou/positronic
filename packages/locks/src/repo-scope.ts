/**
 * Repo locks and sub-locks, which must see each other.
 *
 * A repo lock excludes every other lock on the repo. Sub-locks list paths and
 * run at once when no path of one is, or holds, a path of another. Telling
 * whether a new lock fits means reading every lock on the repo and adding one
 * in a single step, so that step happens under the repo's gate: a lock of its
 * own, held for milliseconds. Repo and sub-lock files are added and dead ones
 * removed only under the gate; a live holder removes its own at any time.
 */

import { mkdir, readdir, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'

import type { LockContext, Seen, Stale, Taking } from './files.js'
import { publish, readAt, releaseIfToken, takeExclusive } from './files.js'
import { holderIsDead } from './holder.js'
import { GATE_FILE, REPO_FILE, SUB_FILE, pathsOverlap } from './layout.js'
import type { LockRecord } from './record.js'
import { LOCK_FORMAT, serializeLock } from './record.js'

export type RepoClaim = Extract<LockRecord, { readonly kind: 'repo' | 'sub' }>

type Busy = { readonly kind: 'busy'; readonly holder: LockRecord }

/** The gate is held for milliseconds; a gate held longer than this is a busy repo. */
const GATE_PATIENCE_MS = 2_000
const GATE_POLL_MS = 5

const conflicts = (want: RepoClaim, held: LockRecord): boolean =>
  want.kind === 'repo' ||
  held.kind === 'repo' ||
  (held.kind === 'sub' && pathsOverlap(want.paths, held.paths))

type Listed = Seen & { readonly path: string }

/** Every repo and sub-lock file in the folder. A file in another format raises. */
export const listRepoLocks = async (folder: string): Promise<readonly Listed[]> => {
  let names: string[]
  try {
    names = await readdir(folder)
  } catch {
    return []
  }
  const listed: Listed[] = []
  for (const name of names.filter((n) => n === REPO_FILE || SUB_FILE.test(n)).sort()) {
    const path = join(folder, name)
    const seen = await readAt(path)
    if (seen !== null) listed.push({ ...seen, path })
  }
  return listed
}

/** Under the gate only: remove dead holders and return who is left. */
const sweepDead = async (
  folder: string,
  ctx: LockContext,
  stale?: Stale,
): Promise<{ readonly live: readonly LockRecord[]; readonly cleared: readonly LockRecord[] }> => {
  const live: LockRecord[] = []
  const cleared: LockRecord[] = []
  for (const { path, record } of await listRepoLocks(folder)) {
    if (!holderIsDead(record, ctx.probe) && stale?.(record) !== true) {
      live.push(record)
      continue
    }
    await rm(path, { force: true })
    cleared.push(record)
  }
  return { live, cleared }
}

/** Run `work` holding the repo's gate, waiting briefly for another engine's step to end. */
const underGate = async <T>(
  folder: string,
  repo: string,
  ctx: LockContext,
  work: () => Promise<T>,
): Promise<T | Busy> => {
  await mkdir(folder, { recursive: true })
  const path = join(folder, GATE_FILE)
  const gate: LockRecord = { kind: 'gate', repo, format: LOCK_FORMAT, ...ctx.stamp() }
  const deadline = Date.now() + GATE_PATIENCE_MS
  for (;;) {
    const taking = await takeExclusive(path, gate, ctx)
    if (taking.kind === 'taken') break
    if (Date.now() >= deadline) return taking
    await sleep(GATE_POLL_MS)
  }
  try {
    return await work()
  } finally {
    await releaseIfToken(path, gate.token)
  }
}

/** Add `want` at `path` if no live lock on the repo conflicts with it. */
export const takeRepoScope = (
  folder: string,
  path: string,
  want: RepoClaim,
  ctx: LockContext,
): Promise<Taking> =>
  underGate(folder, want.repo, ctx, async (): Promise<Taking> => {
    const { live, cleared } = await sweepDead(folder, ctx)
    const blocker = live.find((held) => conflicts(want, held))
    if (blocker !== undefined) return { kind: 'busy', holder: blocker }
    if (!(await publish(path, serializeLock(want)))) {
      throw new Error(`${path}: a lock appeared outside the repo's gate`)
    }
    return { kind: 'taken', cleared }
  })

/** Remove every dead holder on the repo, and every one `stale` names. What was removed. */
export const clearRepoDead = async (
  folder: string,
  repo: string,
  ctx: LockContext,
  stale?: Stale,
): Promise<readonly LockRecord[] | Busy> => {
  const swept = await underGate(folder, repo, ctx, () => sweepDead(folder, ctx, stale))
  return 'kind' in swept ? swept : swept.cleared
}
