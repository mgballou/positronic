/**
 * **Overrides armed ahead of the run that takes them**.
 *
 * `override-week` sent to a run needs a run id, so an override said before the
 * run claims had nowhere to go. An arming names the lane, and either the night
 * its run id carries (`2026-11-30`) or `null` for whichever run on the lane
 * claims next. The daemon reads the lane's armings when it claims, logs each
 * one it takes, and moves the file to `armed/archive/`.
 *
 * Files live in `$XDG_STATE_HOME/positronic/<instance>/armed/`, one per lane
 * and night, so arming the same lane and night twice replaces the first.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { ArmedOverride } from '@positronic/records'

import { RecordUnreadable } from './errors.js'
import { archiveFile } from './files.js'
import { repository } from './repository.js'

/** `<instance state dir>/armed`. */
export const armedDir = (instanceStateDir: string): string => join(instanceStateDir, 'armed')

/** `override-week-<lane>-<night>.json`, or `-next.json` for the lane's next run. */
export const armedFileName = (lane: string, night: string | null): string =>
  `override-week-${lane}-${night ?? 'next'}.json`

/** One arming on disk. */
export type Armed = { readonly path: string; readonly record: ArmedOverride }

/** Write an arming, replacing one for the same lane and night. Returns its path. */
export async function writeArmed(dir: string, record: ArmedOverride): Promise<string> {
  const path = join(dir, armedFileName(record.lane, record.night))
  await repository('armedOverride').write(path, record)
  return path
}

/**
 * The armings for `lane`, oldest first. A file that cannot be read as an
 * arming is listed in `unreadable` and left where it is: the claim must not
 * fail a night over it, and a person can still see and fix it.
 */
export async function readArmed(
  dir: string,
  lane: string,
): Promise<{ readonly armed: readonly Armed[]; readonly unreadable: readonly string[] }> {
  const prefix = `override-week-${lane}-`
  const names = await readdir(dir).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const armed: Armed[] = []
  const unreadable: string[] = []
  for (const name of names.filter((n) => n.startsWith(prefix) && n.endsWith('.json')).sort()) {
    const path = join(dir, name)
    try {
      const record = await repository('armedOverride').read(path)
      if (record !== null && record.lane === lane) armed.push({ path, record })
    } catch (error) {
      if (!(error instanceof RecordUnreadable)) throw error
      unreadable.push(path)
    }
  }
  armed.sort((a, b) => Date.parse(a.record.armedAt) - Date.parse(b.record.armedAt))
  return { armed, unreadable }
}

/** What a claiming run does with each of its lane's armings. */
export type ArmedSettlement = {
  /** On for this run: armed for its night, or for the lane's next run. */
  readonly take: readonly Armed[]
  /** Armed for a night that has gone. Never carried into a later night. */
  readonly expire: readonly Armed[]
  /** For a later night, or a dated arming seen by a run started by name. */
  readonly leave: readonly Armed[]
}

/**
 * Sort a lane's armings for the run claiming it. `night` is the date the
 * run's id carries, or `null` for a run started by name, which is no night:
 * it takes a next-run arming and leaves dated ones alone, so a test run in
 * the afternoon does not use up or expire tonight's.
 */
export function settleArmed(armed: readonly Armed[], night: string | null): ArmedSettlement {
  const take: Armed[] = []
  const expire: Armed[] = []
  const leave: Armed[] = []
  for (const arming of armed) {
    const at = arming.record.night
    if (at === null || (night !== null && at === night)) take.push(arming)
    else if (night !== null && at < night) expire.push(arming)
    else leave.push(arming)
  }
  return { take, expire, leave }
}

/** Move an arming to `armed/archive/<group>/`, where `group` is the run that settled it. */
export const archiveArmed = (dir: string, group: string, arming: Armed): Promise<string> =>
  archiveFile(join(dir, 'archive'), group, arming.path)
