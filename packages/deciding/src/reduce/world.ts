/** What the run knows of the world outside it: locks, sources and agents by name. */

import { FILE_REMOVED } from '../commitment.js'
import type { RunState } from '../event.js'
import type { EventOf } from './fold.js'
import { pathIn } from './helpers.js'

export function lockTaken(state: RunState, base: RunState, event: EventOf<'lock.taken'>): RunState {
  return {
    ...base,
    locks: [
      ...state.locks.filter((l) => l.lock !== event.lock),
      { lock: event.lock, by: event.task },
    ],
  }
}

export function lockReleased(state: RunState, base: RunState, event: EventOf<'lock.released'>): RunState {
  return {
    ...base,
    locks: state.locks.filter(
      (l) => l.run !== undefined || !(l.lock === event.lock && l.by === event.task),
    ),
  }
}

/**
 * Row 34 — the other runs' holds, replaced whole. This run's own holds are
 * kept as they were: they are this log's record, and another run's file
 * cannot speak for them.
 */
export function lockElsewhere(state: RunState, base: RunState, event: EventOf<'lock.elsewhere'>): RunState {
  return {
    ...base,
    locks: [
      ...state.locks.filter((l) => l.run === undefined),
      ...event.holds.map((h) => ({ lock: h.lock, by: h.task, run: h.run })),
    ],
  }
}

/**
 * A `file-removed` takes its path out of `world.paths`, so a `file-exists`
 * precondition stops being met when its file goes; any other event that
 * carries a path puts it in. The event is still kept in `signals` either
 * way — a `signal` precondition matches what was said, not what is on disk.
 */
export function sourceEmitted(state: RunState, base: RunState, event: EventOf<'source.emitted'>): RunState {
  const path = pathIn(event.event.payload)
  const removed = event.event.kind === FILE_REMOVED
  return {
    ...base,
    world: {
      ...state.world,
      paths:
        path === null
          ? state.world.paths
          : removed
            ? state.world.paths.filter((p) => p !== path)
            : state.world.paths.includes(path)
              ? state.world.paths
              : [...state.world.paths, path],
      signals: [...state.world.signals, event.event],
    },
  }
}

export function agentResolved(state: RunState, base: RunState, event: EventOf<'agent.resolved'>): RunState {
  return {
    ...base,
    ambiguities: [
      ...state.ambiguities.filter((a) => a.name !== event.name),
      { name: event.name, chose: event.chose, alsoNamed: event.alsoNamed, at: event.at },
    ],
  }
}

/** Keep unsigned commit notices in the projection so the recap can report them. */
export function commitUnsigned(state: RunState, base: RunState, event: EventOf<'commit.unsigned'>): RunState {
  return {
    ...base,
    unsignedCommits: [
      ...(state.unsignedCommits ?? []),
      { task: event.task, message: event.message, at: event.at },
    ],
  }
}

export function routingResolved(state: RunState, base: RunState, event: EventOf<'routing.resolved'>): RunState {
  return {
    ...base,
    routing: [
      ...(state.routing ?? []),
      {
        kind: event.kind,
        task: event.task,
        workKind: event.workKind,
        model: event.model,
        effort: event.effort,
        source: event.source,
        ...(event.chainIndex === undefined ? {} : { chainIndex: event.chainIndex }),
        at: event.at,
      },
    ],
  }
}
