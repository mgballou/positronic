import { join } from 'node:path'

import { QUEUE_FILE_SOURCE, applyEdit, queueView, reduce } from '../../../packages/deciding/src/index.js'
import type { EventDraft, Instant, QueueEdit, RunState } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import type { QueueReads } from '../../cli/src/adopt-queues.js'
import { readCompletions, readQueueFolder } from '../../cli/src/adopt-queues.js'
import { checkDirectoryRow, pendingLane } from '../../cli/src/adopted-row.js'
import { finishedHandoffs } from './handoff-rows.js'
import { taskFrom } from './inputs.js'
import { retryNameFor, retryOwner, retryReference } from './proposals.js'
import { repairBelongsToRun } from './repair-row.js'

/**
 * read an adopted instance's directory queue into the run.
 *
 * A legacy instance keeps its rows in `queue/<lane>/*.json`, not in the control
 * folder. Each tick this reads the run's own lane and `queue/pending/` (with the
 * reader `adopt --dry-run` uses), maps each row it has not met onto a Positronic
 * task, and appends the same `queue.edited` `add` a control file would. Replay and
 * the reducer see one path. A row it cannot map is logged `queue.rowRefused`; a
 * file it cannot read is logged `queue.fileRefused` until it reads. A row the old
 * engine already finished is not started again, and is logged `queue.rowRefused`
 * once with its completion record's path, so a rerun row is never dropped in silence.
 *
 * A row is added once per run. The log is the memory: a restart finds the row's
 * `add` there and adds nothing. Later edits to a row's file are not followed.
 */

export type QueueLoaderOptions = {
  /** The instance folder, which holds `queue/` and `var/dispatch/done/`. */
  readonly folder: string
  /** The lane the run names. No other lane folder is read. */
  readonly lane: string
  /** The home a `~` in a row's `cwd` stands for. */
  readonly home: string
  /** The instance's handoff records: a row a finished handoff names is finished. */
  readonly handoffs?: string
  readonly queueReads?: QueueReads
  readonly now: Instant
}

export type QueueLoaderResult = {
  readonly state: RunState
  readonly added: number
  readonly refused: number
}

const PENDING = 'pending'
const FROM_QUEUE_FILE = { kind: 'source', source: QUEUE_FILE_SOURCE } as const

/** The folder a legacy engine writes completion records to, which the daemon also reads as sentinels. */
export const legacyDoneDir = (folder: string): string => join(folder, 'var', 'dispatch', 'done')

/** Read the lane and `queue/pending/`, and add every row the run has not met. Appends events; returns the folded state. */
export async function loadQueueFiles(log: EventLog, initial: RunState, options: QueueLoaderOptions): Promise<QueueLoaderResult> {
  let state = initial
  let added = 0
  let refused = 0
  const append = async (draft: EventDraft): Promise<void> => { state = reduce(state, await log.append(draft)) }

  const prior = await log.events()
  const known = new Set<string>([
    ...state.queue.map((task) => String(task.id)),
    ...state.running.map((entry) => String(entry.task.id)),
    ...state.started.map(String),
    ...prior.flatMap((event) => event.kind === 'queue.edited' && event.edit.kind === 'add' ? [String(event.edit.task.id)] : []),
    ...prior.flatMap((event) => event.kind === 'queue.loaded' ? event.tasks.map((task) => String(task.id)) : []),
  ])
  const legacyRetries = new Set(state.runId === null ? [] : state.queue.map((task) =>
    retryNameFor(String(state.runId), String(task.resumeOf ?? task.id))))
  const refusals = new Set(prior.flatMap((event) => event.kind === 'queue.rowRefused' ? [`${event.row}\n${event.why}`] : []))

  const lanes = [options.lane, PENDING]
  const folders = await Promise.all(lanes.map(async (lane) => ({ lane, files: await readQueueFolder(options.folder, lane, options.queueReads) })))
  // A record for a task this run holds is that task's sentinel, which the daemon reads itself.
  const doneAt = new Map((await readCompletions(options.folder, [])).flatMap((entry) => entry.status === 'done' && !known.has(entry.id) ? [[entry.id, entry.path] as const] : []))
  if (options.handoffs !== undefined) {
    const candidates = handoffCandidates(folders, options.lane, known)
    for (const [id, path] of await finishedHandoffs(options.handoffs, candidates)) doneAt.set(id, path)
  }
  const done = new Set(doneAt.keys())

  const unreadable = new Set<string>()
  const seenHere = new Map<string, string>()
  for (const { lane, files } of folders) {
    for (const file of files) {
      if ('unreadable' in file) {
        unreadable.add(file.path)
        if (!(state.unreadFiles ?? []).some((held) => held.file === file.path)) {
          await append({ kind: 'queue.fileRefused', file: file.path, why: file.unreadable, at: options.now, origin: FROM_QUEUE_FILE, causedBy: null })
          refused += 1
        }
        continue
      }
      for (const [at, item] of file.items.entries()) {
        if (!runReads(item, file.path, { run: String(state.runId), lane: options.lane })) continue
        const owner = retryOwner(item)
        const where = `${file.path}#${at + 1}`
        const destination = lane === PENDING ? pendingLane(item) : null
        if (destination !== null && destination !== options.lane) continue
        const mapped = checkDirectoryRow(item, where, {
          folder: options.folder, home: options.home, done, doneAt, known, seen: seenHere,
        })
        if (mapped === null) continue
        if ('why' in mapped) {
          refused += await refuse(mapped.id, mapped.why)
          continue
        }
        // Older rows lack ownership metadata but still use the filing run's name and brief path.
        if (owner === undefined && legacyRetries.has(mapped.row.id) && retryReference(mapped.row.id, mapped.row.brief)) continue
        const edit: QueueEdit = { kind: 'add', task: taskFrom(mapped.row), origin: FROM_QUEUE_FILE }
        await append({ kind: 'queue.edited', edit, outcome: applyEdit(queueView(state), edit), at: options.now, origin: FROM_QUEUE_FILE, causedBy: null })
        known.add(mapped.row.id)
        added += 1
      }
    }
  }

  // A file that read, or is gone, no longer holds the run.
  for (const held of state.unreadFiles ?? []) {
    if (!held.file.startsWith(`queue/${options.lane}/`) && !held.file.startsWith(`queue/${PENDING}/`)) continue
    if (unreadable.has(held.file)) continue
    await append({ kind: 'queue.fileRead', file: held.file, at: options.now, origin: FROM_QUEUE_FILE, causedBy: null })
  }
  return { state, added, refused }

  async function refuse(row: string, why: string): Promise<number> {
    if (refusals.has(`${row}\n${why}`)) return 0
    refusals.add(`${row}\n${why}`)
    await append({ kind: 'queue.rowRefused', row, why, at: options.now, origin: FROM_QUEUE_FILE, causedBy: null })
    return 1
  }
}

/** Whether this run may take a generated row: another run's repair and its own retry are not its work. */
export function runReads(item: unknown, path: string, { run, lane }: { readonly run: string; readonly lane: string }): boolean {
  // The filing run may still have the original pane open.
  const owner = retryOwner(item)
  return repairBelongsToRun(item, path, run) && !(owner?.run === run && owner.lane === lane)
}

/** The names in this lane's files that the run has not met, whose handoff may have finished. */
function handoffCandidates(
  folders: readonly { readonly lane: string; readonly files: Awaited<ReturnType<typeof readQueueFolder>> }[],
  own: string,
  known: ReadonlySet<string>,
): Set<string> {
  const candidates = new Set<string>()
  for (const { lane, files } of folders) {
    for (const file of files) {
      if ('unreadable' in file) continue
      for (const item of file.items) {
        const destination = lane === PENDING ? pendingLane(item) : null
        if (destination !== null && destination !== own) continue
        for (const id of completionIds(item)) if (!known.has(id)) candidates.add(id)
      }
    }
  }
  return candidates
}

/** The row itself and predecessor names that may have finished before this run. */
export function completionIds(item: unknown): string[] {
  if (typeof item !== 'object' || item === null) return []
  const ids = 'name' in item && typeof item.name === 'string' ? [item.name] : []
  if ('preconditions' in item && Array.isArray(item.preconditions)) {
    for (const condition of item.preconditions as unknown[]) {
      if (typeof condition !== 'object' || condition === null || !('kind' in condition) || condition.kind !== 'after'
        || !('tasks' in condition) || !Array.isArray(condition.tasks)) continue
      ids.push(...condition.tasks.filter((id: unknown): id is string => typeof id === 'string'))
    }
  }
  return ids
}
