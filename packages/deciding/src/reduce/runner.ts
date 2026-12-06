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

export function runnerProbed(_state: RunState, base: RunState, event: EventOf<'runner.probed'>): RunState {
  return { ...base, runnerFaults: event.faults }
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
