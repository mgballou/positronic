import type { EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { queueView, sourceId } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import type { FreeDiskReader } from '../../cli/src/machine-guards.js'
import { observeDisk } from './admission.js'

const FROM_DISK_GATE = { kind: 'source', source: sourceId('daemon-disk-gate') } as const
const DISK_HOLDS = new Set(['disk-low', 'disk-unreadable'])

/**
 * Hold rows that declare large output while free space under their directory
 * is below the floor, and release them when it recovers. A held row is not
 * startable, so it takes no seat from the ordinary rows behind it; ordinary
 * rows are never measured. Returns whether the log changed, so the caller
 * replays before it decides.
 */
export async function gateLargeOutputRows(input: {
  readonly state: RunState
  readonly log: EventLog
  readonly measure: FreeDiskReader
  readonly folder: string
  readonly now: Instant
}): Promise<boolean> {
  const { state, log, measure, folder, now } = input
  const held = new Map((state.heldRows ?? []).map((row) => [String(row.task), row]))
  let changed = false
  // A hold on a row that was dropped or has started has nothing left to lift it.
  const waiting = new Set(queueView(state).filter((q) => q.kind === 'pending' && !state.started.includes(q.task.id)).map((q) => String(q.task.id)))
  for (const row of state.heldRows ?? []) {
    if (DISK_HOLDS.has(row.why) && !waiting.has(String(row.task))) {
      await log.append({ at: now, origin: FROM_DISK_GATE, causedBy: state.recent.at(-1)?.id ?? null, kind: 'task.unheld', task: row.task } satisfies EventDraft)
      changed = true
    }
  }
  for (const queued of queueView(state)) {
    const task = queued.task
    if (queued.kind !== 'pending' || state.started.includes(task.id)) continue
    const standing = held.get(String(task.id))
    if (standing !== undefined && !DISK_HOLDS.has(standing.why)) continue
    if (task.largeOutput !== true) {
      // The row no longer declares large output (an amend), so the disk has no say.
      if (standing !== undefined) {
        await log.append({ at: now, origin: FROM_DISK_GATE, causedBy: state.recent.at(-1)?.id ?? null, kind: 'task.unheld', task: task.id } satisfies EventDraft)
        changed = true
      }
      continue
    }

    const cwd = task.cwd ?? folder
    const seen = await observeDisk(measure, cwd)
    const why = seen.kind === 'unreadable' ? 'disk-unreadable' : seen.freeBytes < seen.requiredBytes ? 'disk-low' : null
    const base = { at: now, origin: FROM_DISK_GATE, causedBy: state.recent.at(-1)?.id ?? null }
    if (why === null && standing !== undefined) {
      await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      changed = true
    } else if (why !== null && standing?.why !== why) {
      // A changed reason replaces the old hold: release, then hold again.
      if (standing !== undefined) await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      await log.append({ ...base, kind: 'task.held', task: task.id, cwd, file: cwd, why } satisfies EventDraft)
      changed = true
    }
  }
  return changed
}
