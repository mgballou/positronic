import { mkdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { holderIsDead, systemProbe } from '@positronic/locks'
import type { ProcessProbe } from '@positronic/locks'
import { createFile, readText } from '@positronic/runtime'

/** The cutover fence marker. It imports nothing from the CLI, so the control writer and `wake` can check it cheaply. */
type Env = Readonly<Record<string, string | undefined>>

/** The XDG state home; a relative `XDG_STATE_HOME` is invalid and ignored, as everywhere else. */
const stateBase = (env: Env, home: string): string => {
  const state = env['XDG_STATE_HOME']
  return state !== undefined && isAbsolute(state) ? state : join(home, '.local', 'state')
}

export type FenceRecord = {
  readonly instance: string
  readonly release: string
  /** SHA-256 of every file in the source state when the fence went up. */
  readonly source: Readonly<Record<string, string>>
  /**
   * The process that raised the fence, as a lock records its holder: the pid
   * alone can be reused, so the start time rides with it. A fence written
   * before this field existed has none, and no one can tell it is stale.
   */
  readonly holder?: { readonly pid: number; readonly started: number }
}

/** The calling process as a fence holder. */
export const ownHolder = (): { readonly pid: number; readonly started: number } =>
  ({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000) })

/** A fence whose recorded holder is dead. No holder, or an unreadable start, never counts as dead. */
export const fenceIsStale = (record: FenceRecord, probe: ProcessProbe = systemProbe): boolean =>
  record.holder !== undefined && holderIsDead(record.holder, probe)

/** What a person does about a fence nobody holds. */
const removeStep = (path: string): string => `run positronic init --adopt again, which clears it, or remove ${path}`

export const fencePath = (instance: string, env: Env, home: string): string =>
  join(stateBase(env, home), 'positronic', 'machine', 'cutover', `${instance}.json`)

export async function readFence(instance: string, env: Env, home: string): Promise<FenceRecord | null> {
  const raw = await readText(fencePath(instance, env, home))
  return raw === null ? null : JSON.parse(raw) as FenceRecord
}

/** Old dispatch and intake call this first: while the fence is up, they refuse. */
export async function refuseIfFenced(instance: string, env: Env, home: string, what: string, probe: ProcessProbe = systemProbe): Promise<void> {
  const record = await readFence(instance, env, home)
  if (record === null) return
  const path = fencePath(instance, env, home)
  if (fenceIsStale(record, probe)) {
    throw new Error(`${what}: ${instance} is fenced for cutover, but the cutover that raised the fence has died (pid ${String(record.holder?.pid)} is gone); fix: ${removeStep(path)}`)
  }
  const unknown = record.holder === undefined ? `; if no cutover is running, remove ${path}` : ''
  throw new Error(`${what}: ${instance} is fenced for cutover; fix: wait for adoption to finish, or for it to roll back${unknown}`)
}

/**
 * Lift a fence whose holder died, and say why. `null` when there is no fence or
 * it is not stale. The fence is read again just before the removal, so a
 * different cutover that raised its own fence in between is left alone.
 */
export async function clearStaleFence(instance: string, env: Env, home: string, probe: ProcessProbe = systemProbe): Promise<string | null> {
  const path = fencePath(instance, env, home)
  const raw = await readText(path)
  if (raw === null) return null
  const record = JSON.parse(raw) as FenceRecord
  if (!fenceIsStale(record, probe) || record.holder === undefined) return null
  if (await readText(path) !== raw) return null
  await rm(path, { force: true })
  return `cleared a stale cutover fence for ${instance}: the cutover that raised it (pid ${String(record.holder.pid)}) is gone`
}

/** Raise the fence once. `false` when another cutover already holds it. */
export async function raiseFence(instance: string, env: Env, home: string, record: FenceRecord): Promise<boolean> {
  const path = fencePath(instance, env, home)
  await mkdir(join(path, '..'), { recursive: true })
  return createFile(path, `${JSON.stringify(record, null, 2)}\n`)
}

export async function liftFence(instance: string, env: Env, home: string): Promise<void> {
  await rm(fencePath(instance, env, home), { force: true })
}

