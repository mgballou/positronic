import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { absPath, runId } from '../../../packages/deciding/src/index.js'
import type { MachineLocks } from '../../../packages/locks/src/index.js'
import { archiveFile } from '../../../packages/runtime/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { runClaimResource } from './claim.js'

/**
 * Move one control file into `archive/<group>` under the control folder and return where it
 * went, or null when another reader had already moved it. Throws only while the file is still in place: an `ENOENT` can
 * also mean a broken archive folder, and a failed sync comes after the move is done.
 */
export async function archiveControl(controlDir: string, group: string, path: string): Promise<string | null> {
  try {
    return await archiveFile(join(controlDir, 'archive'), group, path)
  } catch (error) {
    if (!await stat(path).then(() => false, isMissing)) throw error
    return isMissing(error) ? null : join(controlDir, 'archive', group, basename(path))
  }
}

/**
 * Archive a control that names another run, when that run ended, or stopped with no live claim.
 * True once the file is out of the control folder.
 *
 * This only tidies up for a run that is not ours, so nothing that goes wrong here may end this
 * run's loop: not the sibling's log, its claim, or the archive. Any failure leaves the control
 * where it is, and the caller logs it as `control.foreign`.
 */
export async function archiveForeignControl(
  at: { readonly locks: MachineLocks; readonly instance: string; readonly instanceState: string; readonly controlDir: string },
  foreignRun: string,
  path: string,
): Promise<boolean> {
  let archived = false
  try {
    const { ended, stopped } = await siblingEnd(at.instanceState, foreignRun)
    if (ended) {
      await archiveControl(at.controlDir, foreignRun, path)
      return true
    }
    if (!stopped) return false
    const claim = await at.locks.acquire({ kind: 'resource', resource: runClaimResource(at.instance, foreignRun) })
    if (claim.kind === 'busy') return false
    try {
      await archiveControl(at.controlDir, foreignRun, path)
      archived = true
    } finally {
      await claim.lock.release()
    }
  } catch { /* `archived` holds what happened to the file, even when only the release failed. */ }
  return archived
}

async function siblingEnd(instanceState: string, run: string): Promise<{ readonly ended: boolean; readonly stopped: boolean }> {
  // Opening creates a missing log, so look first.
  await stat(join(instanceState, 'runs', run, 'log.jsonl'))
  const log = await FileEventLog.open(absPath(instanceState), runId(run))
  try {
    const events = await log.events()
    return {
      ended: events.some((event) => event.kind === 'run.ended'),
      stopped: events.some((event) => event.kind === 'run.stopped'),
    }
  } finally {
    await log.close()
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
