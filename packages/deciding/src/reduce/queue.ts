/** The queue: what loaded, what was edited, and the rows and files the run refused. */

import type { RunState } from '../event.js'
import { fileQueueOf, queueView } from '../event.js'
import { applyEdit, fileQueueAfter } from '../queue.js'
import type { EventOf } from './fold.js'
import { askForgotten, fromTheQueueFile, owedAfterEdit, owedWith, queueEmptyVoid } from './helpers.js'

/** F-49 — a queue that arrived is the `queue-empty` question answered. */
export function queueLoaded(state: RunState, base: RunState, event: EventOf<'queue.loaded'>): RunState {
  return {
    ...base,
    queue: event.tasks,
    fileQueue: event.tasks,
    owed: owedWith(
      state.owed,
      event.tasks.map((t) => t.id),
    ),
    ...queueEmptyVoid(state),
  }
}

/**
 * Keep the first reason per row for the recap. The run pane needs every new
 * diagnostic from the loader, even if a previous load refused the same id.
 */
export function queueRowRefused(
  state: RunState,
  base: RunState,
  event: EventOf<'queue.rowRefused'>,
): RunState {
  const refusal = { row: event.row, why: event.why }
  const recorded = state.refusedRows.some((r) => r.row === event.row)
    ? base
    : { ...base, refusedRows: [...state.refusedRows, refusal] }
  // Admission also records refusals. Only a queue file needs this notice.
  if (!fromTheQueueFile(event.origin)) return recorded
  return {
    ...recorded,
    pendingLoadRefusals: [...(state.pendingLoadRefusals ?? []), refusal],
    asked: askForgotten(state.asked, 'queue-refused'),
  }
}

/**
 * A file is held once, by path, while it stays bad. Its rows were never in
 * `queue`, so nothing else moves either way.
 */
export function queueFileRefused(
  state: RunState,
  base: RunState,
  event: EventOf<'queue.fileRefused'>,
): RunState {
  return (state.unreadFiles ?? []).some((f) => f.file === event.file)
    ? base
    : {
        ...base,
        unreadFiles: [...(state.unreadFiles ?? []), { file: event.file, why: event.why }],
      }
}

export function queueFileRead(state: RunState, base: RunState, event: EventOf<'queue.fileRead'>): RunState {
  return {
    ...base,
    unreadFiles: (state.unreadFiles ?? []).filter((f) => f.file !== event.file),
  }
}

export function queueEditIgnored(
  state: RunState,
  base: RunState,
  event: EventOf<'queue.editIgnored'>,
): RunState {
  const key = JSON.stringify(event.edit)
  const said = { ...base, fileQueue: fileQueueAfter(fileQueueOf(state), event.edit) }
  return (state.ignoredEdits ?? []).some((seen) => seen.key === key && seen.why === event.why)
    ? said
    : { ...said, ignoredEdits: [...(state.ignoredEdits ?? []), { key, why: event.why }] }
}

/**
 * The verdict is in the log and the queue is re-derived from it, so the
 * event carries no snapshot. An edit the log recorded as applied and that
 * `applyEdit` now refuses changes nothing, which keeps replay total.
 */
export function queueEdited(state: RunState, base: RunState, event: EventOf<'queue.edited'>): RunState {
  /** What the file said moves whether or not the run took it. */
  const said = fromTheQueueFile(event.origin)
    ? { ...base, fileQueue: fileQueueAfter(fileQueueOf(state), event.edit) }
    : base
  if (event.outcome.kind === 'rejected') return said
  const applied = applyEdit(queueView(said), event.edit)
  if (applied.kind === 'rejected') return said
  /** F-49 — an applied edit is the `queue-empty` question answered. */
  return {
    ...said,
    queue: applied.queue.map((q) => q.task),
    owed: owedAfterEdit(state.owed, event.edit),
    ...queueEmptyVoid(state),
  }
}
