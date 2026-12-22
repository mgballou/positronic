import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { EventDraft, Instant, RunState, TaskId } from '../../../packages/deciding/src/index.js'
import { queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { handoffRecords } from '../../../packages/runtime/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

/*
 * A handoff started with a queue row's name (`positronic handoff --row`) has
 * that row: the run does not start it. A finished one finishes the row, and an
 * abandoned one gives it back once its agent is gone from Herdr.
 */

/** The `why` of the hold on a row a handoff has. */
export const HANDOFF_HOLD = 'handoff: a handoff has this row'

const FROM_HANDOFF_GATE = { kind: 'source', source: sourceId('daemon-handoff-gate') } as const

const recordPath = (handoffs: string, task: string): string => join(handoffs, `${task}.json`)

/** Whether the handoff named `task` has finished. A record that will not read is not a finish. */
export const finishedByHandoff = async (handoffs: string, task: string): Promise<boolean> =>
  handoffRecords.read(recordPath(handoffs, task)).then((record) => record?.state === 'done', () => false)

/** Whether the handoff named `task` is still open. `finish` writes its sentinel before its record says done. */
export const openHandoff = async (handoffs: string, task: string): Promise<boolean> =>
  handoffRecords.read(recordPath(handoffs, task))
    .then((record) => record !== null && record.state !== 'done' && record.state !== 'stopped', () => true)

/** Each finished handoff's id and record path. */
export async function finishedHandoffs(handoffs: string): Promise<ReadonlyMap<string, string>> {
  const names = await readdir(handoffs).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 'ENOENT') return []
    throw error
  })
  const finished = new Map<string, string>()
  for (const name of names.filter((entry) => entry.endsWith('.json') && !entry.startsWith('.'))) {
    const id = name.slice(0, -'.json'.length)
    if (await finishedByHandoff(handoffs, id)) finished.set(id, recordPath(handoffs, id))
  }
  return finished
}

/**
 * Hold each unstarted row a handoff has, and lift the hold once none does. A
 * finished handoff still holds: the row stays held until its sentinel is read,
 * so a finish that lands after this tick read sentinels cannot start the row.
 * `abandon` leaves the agent open under the row's name, and a start would hand
 * that agent the row's brief, so an abandoned handoff holds while `hasAgent`
 * sees it. A record that will not read holds too, as does a Herdr that will not
 * answer: neither can show the row is free. Returns whether the log changed.
 */
export async function gateHandoffRows(input: {
  readonly state: RunState
  readonly log: EventLog
  readonly handoffs: string
  readonly now: Instant
  readonly hasAgent: (name: string) => Promise<boolean>
}): Promise<boolean> {
  const { state, log, handoffs, now, hasAgent } = input
  const holds = new Map((state.heldRows ?? []).map((row) => [String(row.task), row.why]))
  const waiting = queueView(state).flatMap((q) => q.kind === 'pending' && !state.started.includes(q.task.id) ? [q.task] : [])
  const stillWaiting = new Set(waiting.map((task) => String(task.id)))
  const base = { at: now, origin: FROM_HANDOFF_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  let changed = false
  const append = async (draft: EventDraft): Promise<void> => {
    await log.append(draft)
    changed = true
  }
  const lift = (task: TaskId): Promise<void> => append({ ...base, kind: 'task.unheld', task })

  for (const row of state.heldRows ?? []) {
    if (row.why === HANDOFF_HOLD && !stillWaiting.has(String(row.task))) await lift(row.task)
  }
  for (const task of waiting) {
    const file = recordPath(handoffs, String(task.id))
    const taken = await handoffRecords.read(file)
      .then(async (record) => record !== null && (record.state !== 'stopped' || await hasAgent(String(task.id))))
      .catch(() => true)
    const why = holds.get(String(task.id))
    if (!taken) {
      if (why === HANDOFF_HOLD) await lift(task.id)
      continue
    }
    if (why === HANDOFF_HOLD) continue
    // A row holds one reason at a time, and this one outlasts the rest: no other gate lifts it.
    if (why !== undefined) await lift(task.id)
    await append({ ...base, kind: 'task.held', task: task.id, cwd: String(task.cwd ?? ''), file, why: HANDOFF_HOLD })
  }
  return changed
}
