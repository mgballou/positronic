import type { Event, EventDraft, EventId, RunState, TaskId } from '../../../packages/deciding/src/index.js'
import { mins, ruleId } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

import type { PromptCause, PromptOutcome } from './send-prompt.js'

type Stuck = Extract<Event, { kind: 'task.stuck' }>
type Notice = { readonly stuck: Stuck; dialog: string; failures: number; lastFailure: number }

function addNotice(pending: Map<EventId, Notice>, event: Stuck): void {
  if (event.evidence === 'prepaid-row-ceiling') return
  pending.set(event.id, { stuck: event, dialog: event.lastStatus ?? '', failures: 0, lastFailure: 0 })
}

function clearTask(pending: Map<EventId, Notice>, task: TaskId): void {
  for (const [id, notice] of pending) if (notice.stuck.task === task) pending.delete(id)
}

/** Old notices have no cause. The idle notice's intent carried just the row and its terminal tail. */
function legacyCause(pending: Map<EventId, Notice>, slots: Readonly<Record<string, string>> | undefined) {
  if (slots?.['dialog'] === undefined || Object.keys(slots).length !== 2) return
  return [...pending.values()].findLast(notice => String(notice.stuck.task) === slots['agent'])?.stuck.id
}

function recoveredNotices(events: readonly Event[]): Map<EventId, Notice> {
  const pending = new Map<EventId, Notice>()
  const open = new Set<EventId>()
  let putting: EventId | undefined
  for (const event of events) {
    if (event.kind === 'task.started' || event.kind === 'task.adopted') clearTask(pending, event.task)
    if (event.kind === 'task.stuck') addNotice(pending, event)
    if (!('prompt' in event) || event.prompt !== 'agent-blocked') continue
    if (event.kind === 'prompt.putting') {
      putting = event.causedBy ?? legacyCause(pending, event.slots)
      if (putting === undefined) continue
      const notice = pending.get(putting)
      if (notice !== undefined) {
        open.add(putting)
        notice.dialog = event.slots?.['dialog'] ?? notice.dialog
      }
    }
    if (event.kind === 'prompt.sent') {
      const cause = event.causedBy ?? legacyCause(pending, event.slots)
      if (cause !== undefined) {
        pending.delete(cause)
        open.delete(cause)
      }
      if (putting === cause) putting = undefined
    }
    if (event.kind === 'prompt.undelivered') {
      const cause = event.causedBy === undefined ? putting : event.causedBy
      if (cause == null) continue
      const notice = pending.get(cause)
      if (notice !== undefined) {
        notice.failures += 1
        notice.lastFailure = event.at
      }
      open.delete(cause)
      if (putting === cause) putting = undefined
    }
  }
  // A durable intent with no outcome follows the daemon's existing assumed-delivery rule.
  for (const cause of open) pending.delete(cause)
  // Older stuck records have no terminal tail. Only their own failed intent shows an owner notice was due.
  for (const [cause, notice] of pending) {
    if (notice.stuck.lastStatus === null && notice.failures === 0) pending.delete(cause)
  }
  return pending
}

/** Retry known failures after 1, 2, 4, 8, 16 and then 30 minutes, while the row is running. */
export function idleNotices(
  log: EventLog, clock: () => number,
  send: (task: TaskId, dialog: string, cause: PromptCause) => Promise<PromptOutcome>,
) {
  let pending: Map<EventId, Notice> | undefined
  return {
    append: async (draft: EventDraft) => {
      const event = await log.append(draft).catch((error: unknown) => {
        if (draft.kind === 'task.stuck') pending = undefined
        throw error
      })
      if (pending !== undefined && event.kind === 'task.stuck' && event.lastStatus !== null) addNotice(pending, event)
      if (pending !== undefined && (event.kind === 'task.started' || event.kind === 'task.adopted')) clearTask(pending, event.task)
      return event
    },
    retryIdleNotices: async (state: RunState) => {
      pending ??= recoveredNotices(await log.events())
      const running = new Set(state.running.map(row => row.task.id))
      for (const [id, notice] of pending) {
        if (!running.has(notice.stuck.task)) {
          pending.delete(id)
          continue
        }
        const gap = mins(Math.min(30, 2 ** (notice.failures - 1)))
        if (notice.failures > 0 && clock() - notice.lastFailure < gap) continue
        const outcome = await send(notice.stuck.task, notice.dialog, {
          origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: id,
        }).catch((error: unknown) => {
          pending = undefined // A failed log write leaves delivery ambiguous. Re-read the durable intent.
          throw error
        })
        if (outcome.kind === 'sent') pending.delete(id)
        else {
          notice.failures += 1
          notice.lastFailure = clock()
        }
      }
    },
  }
}
