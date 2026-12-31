/** Runner chains and pools: waits, falls, skips, probes, and the standstill when nothing fits. */

import type { RunState } from '../event.js'
import type { EventOf } from './fold.js'
import { askForgotten, waitFor, withStat } from './helpers.js'

/** A runner in the chain could not start; the daemon tries the next. */
export function runnerSkipped(state: RunState, base: RunState, event: EventOf<'runner.skipped'>): RunState {
  return event.pool === undefined
    ? base
    : {
        ...base,
        poolStats: withStat(state.poolStats, event.pool, (stat) => ({
          ...stat,
          faultFalls: stat.faultFalls + 1,
        })),
      }
}

export function runnerWaited(state: RunState, base: RunState, event: EventOf<'runner.waited'>): RunState {
  const previous = waitFor(state.runnerWaits, event.task)
  return {
    ...base,
    runnerWaits: [
      ...state.runnerWaits.filter((w) => w.task !== event.task),
      {
        task: event.task,
        pool: event.pool,
        chainIndex: event.chainIndex,
        since: previous?.since ?? event.since,
        accountedSeconds: previous?.accountedSeconds ?? 0,
      },
    ],
  }
}

export function runnerWaitsObserved(state: RunState, base: RunState, event: EventOf<'runner.waits_observed'>): RunState {
  if (event.order === undefined) return base
  const waits = new Map(state.runnerWaits.map(wait => [wait.task, wait]))
  const moved = new Set(event.order)
  return {
    ...base,
    runnerWaits: [
      ...state.runnerWaits.filter(wait => !moved.has(wait.task)),
      ...event.order.flatMap(task => waits.get(task) ?? []),
    ],
  }
}

export function runnerFell(state: RunState, base: RunState, event: EventOf<'runner.fell'>): RunState {
  const previous = waitFor(state.runnerWaits, event.task)
  return {
    ...base,
    runnerWaits:
      previous === undefined
        ? state.runnerWaits
        : state.runnerWaits.map((w) =>
            w.task === event.task
              ? {
                  ...w,
                  pool: event.nextPool,
                  chainIndex: event.chainIndex + 1,
                  accountedSeconds: event.waitedSeconds,
                }
              : w,
          ),
    poolStats: withStat(state.poolStats, event.pool, (stat) => ({
      ...stat,
      waitedSeconds:
        stat.waitedSeconds + Math.max(0, event.waitedSeconds - (previous?.accountedSeconds ?? 0)),
      saturationFalls: stat.saturationFalls + 1,
    })),
  }
}

/**
 * **A usage limit is not a fault, whatever an older log called it.** Daemons up
 * to 0.1.0-rc.2 wrote `codex-usage-limit` here, and only a running Codex pane
 * could clear it. A run taken over from one of them would stay shut for good, so
 * the name is dropped on the way in; `task.limited` carries a limit now.
 */
export function runnerProbed(_state: RunState, base: RunState, event: EventOf<'runner.probed'>): RunState {
  return { ...base, runnerFaults: event.faults.filter((fault) => fault.fault !== 'codex-usage-limit') }
}

/**
 * Remembered so it is said once. A new standstill is a new question, so the
 * count of times the last one was put goes with it and `askAgain` starts
 * from nothing.
 */
export function runNothingFits(
  state: RunState,
  base: RunState,
  event: EventOf<'run.nothing_fits'>,
): RunState {
  const { id: _id, origin: _origin, causedBy: _causedBy, kind: _kind, ...said } = event
  return {
    ...base,
    nothingFits: said,
    asked: askForgotten(state.asked, 'nothing-fits'),
  }
}
