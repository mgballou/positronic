import { createHash } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { readText } from '@positronic/runtime'
import { defaultLocksRoot, holderIsDead, machineLocks, parseLock, systemProbe } from '@positronic/locks'
import type { ProcessProbe } from '@positronic/locks'

import { replayLog } from './adoption-safety.js'
import { fenceIsStale, fencePath, readFence } from './cutover-marker.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'

/**
 * The first-cutover boundary. Adoption copies the old instance's state
 * once, so nothing may write to it while it is copied. The supported boundary is
 * a fully drained one: no active row, no live machine lock owned by the instance,
 * no control or queue write still in flight. Adoption refuses until it is
 * reached. It never transfers a live lock.
 */
export type Blocker = {
  readonly kind: 'active-row' | 'owned-lock' | 'in-flight-intake' | 'fence-held'
  readonly detail: string
}

/** Serialize fence cleanup and replacement across every adopter on this machine. */
export async function withFenceMutation<T>(instance: string, env: Env, home: string, action: () => Promise<T>): Promise<T> {
  const identity = createHash('sha256').update(instance).digest('hex')
  const locks = machineLocks({ instance: `cutover-${identity}`, root: defaultLocksRoot(env, home) })
  const resource = `cutover-${identity}`
  const acquired = await locks.acquire({ kind: 'resource', resource }, { wait: 30_000 })
  if (acquired.kind !== 'held') throw new Error(`cutover refused: could not serialize fence mutations for ${instance}`)
  try {
    return await action()
  } finally {
    await acquired.lock.release()
  }
}

/** Remove the cutover fence only while it still belongs to this adoption. */
export async function liftOwnedFence(instance: string, env: Env, home: string, ownerToken: string): Promise<void> {
  await withFenceMutation(instance, env, home, async () => {
    const fence = await readFence(instance, env, home)
    if (fence === null || !('ownerToken' in fence) || fence.ownerToken !== ownerToken) return
    await rm(fencePath(instance, env, home), { force: true })
  })
}

async function names(directory: string): Promise<string[]> {
  return readdir(directory).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
}

async function logs(stateRoot: string): Promise<{ run: string; raw: string }[]> {
  const found: { run: string; raw: string }[] = []
  for (const run of await names(join(stateRoot, 'runs'))) {
    const raw = await readText(join(stateRoot, 'runs', run, 'log.jsonl'))
    if (raw !== null) found.push({ run, raw })
  }
  return found
}

/** The lane and time a run's first `run.claimed` names, or null for a run that claimed none. */
function claimOf(raw: string): { readonly lane: string; readonly at: number } | null {
  for (const line of raw.split('\n')) {
    if (!line.includes('"run.claimed"')) continue
    try {
      const event = JSON.parse(line) as { kind?: unknown; lane?: unknown; at?: unknown }
      if (event.kind === 'run.claimed' && typeof event.lane === 'string' && typeof event.at === 'number') return { lane: event.lane, at: event.at }
    } catch { /* a damaged line claims nothing */ }
  }
  return null
}

/** When each task's completion records in `var/dispatch/done/` and its `archive/` say it last finished, as epoch milliseconds. */
async function finishes(stateRoot: string): Promise<Map<string, number>> {
  const finished = new Map<string, number>()
  for (const folder of [join(stateRoot, 'dispatch', 'done'), join(stateRoot, 'dispatch', 'done', 'archive')]) {
    for (const name of (await names(folder)).filter((entry) => entry.endsWith('.json'))) {
      let record: { task?: unknown; finished_at?: unknown }
      try {
        record = JSON.parse(await readText(join(folder, name)) ?? 'null') as typeof record
      } catch {
        continue
      }
      // A rerun's record is `<n>-<task>.json`.
      const task = typeof record?.task === 'string' ? record.task : name.slice(0, -'.json'.length).replace(/^\d+-/, '')
      const at = typeof record?.finished_at === 'string' ? Date.parse(record.finished_at) : Number.NaN
      if (!Number.isNaN(at) && at > (finished.get(task) ?? -Infinity)) finished.set(task, at)
    }
  }
  return finished
}

/**
 * Rows a run log still shows running. A run the old engine lost (a crash, a power cut) never logs
 * its rows' ends, so two things count a row as ended all the same: a completion record that
 * finished after the row started, and a later run claimed on the same lane, which holds one run
 * at a time. A lane's newest run with a row and no record still blocks.
 */
async function activeRows(stateRoot: string): Promise<Blocker[]> {
  const blockers: Blocker[] = []
  const runs = (await logs(stateRoot)).map(({ run, raw }) => ({ run, raw, claim: claimOf(raw) }))
  const finished = await finishes(stateRoot)
  for (const { run, raw, claim } of runs) {
    const superseded = claim !== null && runs.some((other) => other.claim?.lane === claim.lane && other.claim.at > claim.at)
    if (superseded) continue
    for (const { task, since } of replayLog(raw).running) {
      if ((finished.get(String(task.id)) ?? -Infinity) > since) continue
      blockers.push({ kind: 'active-row', detail: `row ${task.id} is running in run ${run}; fix: let it finish or stop it, then repeat` })
    }
  }
  return blockers
}

async function lockFiles(root: string): Promise<string[]> {
  const files = (await names(join(root, 'resources'))).map(name => join(root, 'resources', name))
  for (const repo of await names(join(root, 'repos'))) {
    for (const name of await names(join(root, 'repos', repo))) files.push(join(root, 'repos', repo, name))
  }
  return files.filter(file => file.endsWith('.json'))
}

/** Live machine locks the instance holds. A dead holder's lock is cleared by the next take and does not count. */
async function ownedLocks(instance: string, env: Env, home: string, probe: ProcessProbe): Promise<Blocker[]> {
  const blockers: Blocker[] = []
  for (const file of await lockFiles(defaultLocksRoot(env, home))) {
    const raw = await readText(file)
    if (raw === null) continue
    const record = parseLock(file, raw)
    if (record.instance === instance && !holderIsDead(record, probe)) {
      blockers.push({ kind: 'owned-lock', detail: `machine lock ${basename(file)} is held by pid ${String(record.pid)}; fix: stop that process, then repeat (locks are never transferred)` })
    }
  }
  return blockers
}

/** Control files with no receipt in any run log, and drafts of writes that have not landed. */
async function inFlightIntake(roots: readonly string[], queueRoot: string): Promise<Blocker[]> {
  const blockers: Blocker[] = []
  const received = new Set<string>()
  for (const root of roots) {
    for (const { raw } of await logs(root)) {
      for (const line of raw.split('\n')) {
        try {
          const event = JSON.parse(line) as { kind?: unknown; path?: unknown }
          if (typeof event.kind === 'string' && event.kind.startsWith('control.') && typeof event.path === 'string') received.add(basename(event.path))
        } catch { /* a blank or damaged line carries no receipt */ }
      }
    }
  }
  for (const root of roots) {
    for (const name of await names(join(root, 'control'))) {
      if (name.endsWith('.tmp')) blockers.push({ kind: 'in-flight-intake', detail: `control write ${name} has not landed; fix: wait for the writer to finish, then repeat` })
      else if (name.endsWith('.json') && !received.has(name)) blockers.push({ kind: 'in-flight-intake', detail: `control file ${name} has no receipt in any run log; fix: let the old owner read it, then repeat` })
    }
  }
  for (const name of await names(queueRoot)) {
    if (/^\.queue\.json\..*\.tmp$/.test(name)) blockers.push({ kind: 'in-flight-intake', detail: `queue write ${name} has not landed; fix: wait for the writer to finish, then repeat` })
  }
  return blockers
}

/** Everything that stops a first cutover now. Empty means the boundary is drained. */
export async function drainBlockers(
  root: string,
  instance: string,
  env: Env,
  home: string,
  probe: ProcessProbe = systemProbe,
  /** The caller raised the fence itself, so its own fence is not a blocker. */
  ownFence = false,
): Promise<Blocker[]> {
  const sourceState = join(root, 'var')
  const copiedState = stateDir(instance, env, home)
  const blockers: Blocker[] = []
  const fence = ownFence ? null : await readFence(instance, env, home)
  if (fence !== null && fenceIsStale(fence, probe)) {
    blockers.push({ kind: 'fence-held', detail: `the cutover that raised the fence for ${instance} has died; fix: run positronic init --adopt again, which clears it, or remove ${fencePath(instance, env, home)}` })
  } else if (fence !== null) {
    blockers.push({ kind: 'fence-held', detail: `another cutover holds the fence for ${instance}; fix: let it finish or roll back, then repeat` })
  }
  blockers.push(...await activeRows(sourceState))
  blockers.push(...await ownedLocks(instance, env, home, probe))
  blockers.push(...await inFlightIntake([sourceState, copiedState], root))
  return blockers
}

export async function assertDrained(root: string, instance: string, env: Env, home: string, probe?: ProcessProbe, ownFence = false): Promise<void> {
  const blockers = await drainBlockers(root, instance, env, home, probe, ownFence)
  if (blockers.length > 0) {
    throw new Error(`cutover refused: the boundary is not drained; nothing was changed\n${blockers.map(({ kind, detail }) => `- ${kind}: ${detail}`).join('\n')}`)
  }
}
