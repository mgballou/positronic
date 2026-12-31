import { access, mkdir, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { readMetadata, readText, replaceFile } from '@positronic/runtime'
import { isInstanceName } from '../../../packages/deciding/src/names.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'
import { instanceFolder } from './install-config.js'
import { releaseRoot } from './install-release.js'
import { invokedCommand } from './command.js'

/** The two settings every release can read from an instance's config, whatever else a newer release has written there. */
export type Pin = { readonly name: string; readonly runtime?: string | undefined }

/** A release that is being installed and has not passed doctor. It outlives a kill, so the next start can put `previous` back. */
export type Pending = {
  readonly version: string
  readonly previous: string
  /** `positronic.config.json` as `previous` last wrote it. The new release may add settings that `previous` refuses. */
  readonly config: string
}

export const configPath = (folder: string): string => join(instanceFolder(folder), 'positronic.config.json')
/** The release folder that holds an installed `bin/positronic.mjs`. */
export const rootOf = (runtime: string): string => dirname(dirname(runtime))
/** The machine lock one release check holds, from its look for a release until its run holds its claim. */
export const releaseCheckLock = (instance: string): string => `release-check-${instance}`

const pendingPath = (instance: string, env: Env, home: string): string => join(stateDir(instance, env, home), 'release-pending.json')

export async function readPin(folder: string): Promise<Pin> {
  const text = await readMetadata([instanceFolder(folder)], configPath(folder))
  if (text === null) throw new Error(`Missing positronic.config.json; fix: run ${invokedCommand('init')}`)
  const { name, runtime } = JSON.parse(text) as { name?: unknown; runtime?: unknown }
  if (!isInstanceName(name)) throw new Error('Invalid config; fix: edit positronic.config.json')
  return { name, runtime: typeof runtime === 'string' ? runtime : undefined }
}

export async function writePending(instance: string, pending: Pending, env: Env, home: string): Promise<void> {
  const path = pendingPath(instance, env, home)
  await mkdir(dirname(path), { recursive: true })
  await replaceFile(path, `${JSON.stringify(pending)}\n`)
}

export const clearPending = (instance: string, env: Env, home: string): Promise<void> => rm(pendingPath(instance, env, home), { force: true })

/** The update that never finished, if any. A pin somebody has moved to a third release since is theirs. */
export async function unfinished(pin: Pin, env: Env, home: string): Promise<Pending | null> {
  const text = await readText(pendingPath(pin.name, env, home))
  if (text === null || pin.runtime === undefined) return null
  const pending = JSON.parse(text) as Pending
  return pin.runtime === pending.previous || basename(rootOf(pin.runtime)) === pending.version ? pending : null
}

export const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

/**
 * The instance's pinned runtime when this process runs a different installed release of the same
 * instance: an upgrade moved the pin after the job file was loaded, or while this start waited.
 * A development checkout or an npx run is nobody's installed release and stays as it is, and no
 * start moves to a release that has not passed doctor.
 */
export async function pinnedRuntime(pin: Pin, own = releaseRoot(), env: Env = process.env, home = homedir()): Promise<string | undefined> {
  if (pin.runtime === undefined) return undefined
  const pending = await unfinished(pin, env, home).catch(() => null)
  if (pending !== null && pin.runtime !== pending.previous) return undefined
  const [pinned, running] = await Promise.all([realpath(pin.runtime), realpath(own)]).catch(() => [undefined, undefined])
  if (pinned === undefined || running === undefined) return undefined
  const root = rootOf(pinned)
  return root !== running && dirname(root) === dirname(running) ? pin.runtime : undefined
}
