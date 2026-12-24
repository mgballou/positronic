import type { RunState } from '../event.js'
import type { TaskId } from '../primitives.js'
import { refusalKey } from '../no-room.js'
import type { EventOf } from './fold.js'

/**
 * Keeps the refusal last written for the row, so the next tick can tell
 * whether its reason changed (`refusalKey`). Nothing else about the run moves.
 */
export function runNoRoom(state: RunState, base: RunState, event: EventOf<'run.no_room'>): RunState {
  const written = {
    task: event.task,
    key: refusalKey(event),
    why: String(event.why),
    shortfall: Number(event.shortfall),
    at: event.at,
  }
  return {
    ...base,
    noRoom: [...(state.noRoom ?? []).filter((row) => row.task !== event.task), written],
  }
}

/** The row has started, been held or been abandoned: a reason it gets later is news. */
export function withoutRefusal(state: RunState, task: TaskId): RunState {
  return (state.noRoom ?? []).some((row) => row.task === task)
    ? { ...state, noRoom: (state.noRoom ?? []).filter((row) => row.task !== task) }
    : state
}
