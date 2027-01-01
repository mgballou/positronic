import type { Event, EventDraft, RunState } from './event.js'
import { eventFold } from './event-fold.js'
import { duration, mins, ruleId } from './primitives.js'
import type { Instant, TaskId } from './primitives.js'

type WaitEvent = Extract<Event, { kind: 'task.pane_wait' }>
type Escalation = WaitEvent & { wait: 'escalated' }
type CurrentWait = WaitEvent & { wait: 'blocked' | 'escalated' }
type Row = RunState['running'][number]

export const paneWaits = eventFold<Event, { current: Map<TaskId, CurrentWait>; escalations: Escalation[] }>(
  () => ({ current: new Map(), escalations: [] }),
  ({ current, escalations }, event) => {
    if (event.kind !== 'task.pane_wait') return
    if (event.wait === 'cleared') current.delete(event.task)
    else current.set(event.task, event)
    if (event.wait === 'escalated') escalations.push(event)
  },
)

export function currentPaneWait(events: readonly Event[], row: Row): CurrentWait | undefined {
  const wait = paneWaits(events).current.get(row.task.id)
  return wait?.pane === row.pane && wait.rowSince === row.since ? wait : undefined
}

/** An object is a confirmed block. False is a confirmed break. Unknown readings leave the clock alone. */
export function observePaneWait(
  row: Row, wait: CurrentWait | undefined, status: { readonly command: string | null } | false | undefined, at: Instant,
): Extract<EventDraft, { kind: 'task.pane_wait' }> | null {
  if (status === undefined) return null
  const base = {
    at, kind: 'task.pane_wait', task: row.task.id, pane: row.pane, rowSince: row.since,
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: wait?.id ?? null,
  } as const
  if (status === false) return wait === undefined ? null : { ...base, wait: 'cleared' }
  if (wait === undefined) return { ...base, wait: 'blocked', command: status.command }
  if (wait.wait === 'escalated') return null
  const blockedAt = wait.blockedAt ?? wait.at
  const elapsed = at - blockedAt
  const command = status.command ?? wait.command
  if (elapsed >= mins(5)) return { ...base, wait: 'escalated', command, waited: duration(elapsed) }
  return command === wait.command ? null : { ...base, wait: 'blocked', command, blockedAt }
}
