import { join, dirname } from 'node:path'

import type { Event, PaneId } from '../../../packages/deciding/src/index.js'
import { fileAway } from '../../../packages/runtime/src/index.js'
import { eventFold } from './event-fold.js'

/** A sentinel the run has logged `sentinel.seen` for, and what its cleanup touches. */
export type SeenSentinel = {
  readonly task: string
  /** The pane the task ran in, when the run knew it. */
  readonly pane: PaneId | undefined
  /** The sentinel file. */
  readonly path: string
  /** Whether it is an adopted instance's completion record (`var/dispatch/done/<task>.json`) still to file. */
  readonly legacy: boolean
}

/** The `operation` of the `daemon.fault_observed` a failed cleanup logs. */
export const CLEANUP_OPERATION = 'finished task cleanup'

/**
 * What the run does once a task's sentinel is logged: close the
 * task's pane, which nothing else closes after a finish, and file an adopted record under
 * `done/archive/` as the old engine did (`<n>-<task>.json` when the task ran before), so the
 * done folder holds only records not yet read. `readCompletions` reads both folders.
 *
 * The run retries it every pass until it logs `agent.retired`, so each step is idempotent: a
 * record already gone from the done folder is filed, and a workspace or pane herdr says does not
 * exist is closed. So is one whose id now holds something else: `closeWorkspace` closes only what
 * herdr still names as the task's, and resolves for the rest. Any other failure throws, an owner it
 * cannot read among them, and the next pass tries again.
 */
export function finishedTaskCleanup(closeWorkspace: (name: string, pane?: PaneId) => Promise<void>) {
  return async (seen: SeenSentinel): Promise<void> => {
    // Each step is tried on its own: a pane that will not close still leaves the record filed.
    const failures: string[] = []
    if (seen.legacy) {
      try { await fileAway(seen.path, join(dirname(seen.path), 'archive')) } catch (error) {
        if (!isMissing(error)) failures.push(`filing ${seen.path}: ${messageOf(error)}`)
      }
    }
    try { await closeWorkspace(seen.task, seen.pane) } catch (error) {
      if (!goneFromHerdr(error)) failures.push(`closing the pane of ${seen.task}: ${messageOf(error)}`)
    }
    if (failures.length > 0) throw new Error(failures.join('; '))
  }
}

/** A finished task whose cleanup this run has not logged `agent.retired` for. */
export type PendingCleanup = {
  readonly task: string
  /**
   * The pane `state.running` held for the task when its sentinel was seen: the pane of its last
   * `task.started` or `task.adopted`, unless a `task.abandoned` came after.
   */
  readonly pane: PaneId | undefined
  /** The message of the last cleanup failure logged for the task, to log a repeat only once. */
  readonly lastFailure: string | undefined
}

/**
 * The tasks in this run's log with a `sentinel.seen` and no later `agent.retired`, in the order
 * their sentinels were seen. A crash between the two, or a cleanup that failed, leaves one here.
 */
export function pendingCleanups(events: readonly Event[]): PendingCleanup[] {
  return [...cleanupsIn(events).pending].map(([task, entry]) => ({ task, ...entry }))
}

const cleanupsIn = eventFold<Event, {
  readonly panes: Map<string, PaneId>
  /** A row a handoff finished never started here, so its pane is the handoff's and stays open. */
  readonly ran: Set<string>
  readonly pending: Map<string, { pane: PaneId | undefined; lastFailure: string | undefined }>
}>(() => ({ panes: new Map(), ran: new Set(), pending: new Map() }), ({ panes, ran, pending }, event) => {
  if (event.kind === 'task.started' || event.kind === 'task.adopted') {
    ran.add(String(event.task))
    panes.set(String(event.task), event.pane)
  }
  // As `reduce` takes an abandoned or requeued task out of `running`: its pane was closed then.
  else if (event.kind === 'task.abandoned' || event.kind === 'task.limit_requeued') panes.delete(String(event.task))
  else if (event.kind === 'sentinel.seen' && ran.has(String(event.task))) {
    const task = String(event.task)
    pending.set(task, { pane: panes.get(task), lastFailure: pending.get(task)?.lastFailure })
  } else if (event.kind === 'agent.retired') pending.delete(String(event.task))
  else if (event.kind === 'daemon.fault_observed' && event.operation === CLEANUP_OPERATION && event.task !== undefined) {
    const entry = pending.get(String(event.task))
    if (entry !== undefined) entry.lastFailure = event.message
  }
})

/** Herdr names a workspace or pane it does not have `workspace_not_found` or `pane_not_found`. */
function goneFromHerdr(error: unknown): boolean {
  return /\b(?:workspace|pane)_not_found\b/.test(messageOf(error))
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
