/** The run's own lifecycle: claim, start, stop, ground, end, and the phase it is in. */

import { isGrounded, maxLifeOf, rowDeadlineOf } from '../max-life.js'
import type { RunState } from '../event.js'
import type { Instant } from '../primitives.js'
import { isAfter } from '../primitives.js'
import type { EventOf } from './fold.js'
import { askForgotten, claimedOver, titleOf } from './helpers.js'

/**
 * §7 row 1. A second claim on the same run id is the successor taking a run
 * the previous owner never ended, so the count is the evidence `decide`
 * reads. A claim on a *different* id starts that id's count at one.
 */
export function runClaimed(state: RunState, base: RunState, event: EventOf<'run.claimed'>): RunState {
  return {
    ...base,
    runId: event.runId,
    lane: event.lane,
    /**
     * F-35. `titleOf` reads the lane for a claim written before the field
     * existed — `asEvent` casts rather than validates, so a log from
     * yesterday really does reach here with no title however required the
     * type says it is.
     */
    title: titleOf(event),
    claims: state.runId === event.runId ? state.claims + 1 : 1,
    claimedAt: event.at,
    ...claimedOver(state, event.at),
  }
}

/** The logged cutoff wins over the seed's; a line with none leaves the seed's. */
export function runStarted(_state: RunState, base: RunState, event: EventOf<'run.started'>): RunState {
  return {
    ...base,
    startedAt: event.at,
    ...(event.deadline === undefined ? {} : { deadline: event.deadline }),
  }
}

/** The backstop fired. `decide` reads this to fire it only once. */
export function runOverran(_state: RunState, base: RunState, event: EventOf<'run.overran'>): RunState {
  return { ...base, overran: { at: event.at, phase: event.phase } }
}

function closeGroundPause(state: RunState, until: Instant): Pick<RunState, 'groundPauses'> {
  if (!isGrounded(state) || state.grounded === null || until <= state.grounded.at) return {}
  return { groundPauses: [...(state.groundPauses ?? []), { from: state.grounded.at, until }] }
}

/**
 * **The first person to say stop is the one the recap names.**
 *
 * `??` rather than an overwrite, because a second file is a second person
 * asking for something already happening. Overwriting would let a later
 * arrival take credit for an ending it did not cause, and the run has been
 * refusing work since the first one.
 */
export function runStopped(state: RunState, base: RunState, event: EventOf<'run.stopped'>): RunState {
  return {
    ...base,
    ...closeGroundPause(state, event.at),
    stopped: state.stopped ?? { at: event.at, by: event.origin },
  }
}

/**
 * **Grounded, and by the first person who said so** — `??` for the stop's
 * reason. Nothing else moves: the phase, the queue and what is running are
 * left exactly as they were, which is what lets `unground` put the same run
 * back rather than a new one.
 */
export function runGrounded(state: RunState, base: RunState, event: EventOf<'run.grounded'>): RunState {
  return {
    ...base,
    grounded: state.grounded ?? { at: event.at, by: event.origin },
  }
}

export function runUngrounded(state: RunState, base: RunState, event: EventOf<'run.ungrounded'>): RunState {
  return { ...base, ...closeGroundPause(state, event.at), grounded: null }
}

/** The cutoff moves, and the time already granted to the run and its rows survives replay. */
export function runUntilSet(state: RunState, base: RunState, event: EventOf<'run.until_set'>): RunState {
  const kept = rowDeadlineOf(state)
  return {
    ...base,
    deadline: event.until,
    previousMaxLife: maxLifeOf(state),
    rowDeadline: kept === null || isAfter(kept, event.until) ? kept : event.until,
  }
}

/**
 * `weekAtStart` goes with `startedAt` for one reason: it is *the figure this
 * run began against*, and once there is no run there is nothing for it to be
 * the start of. Left standing, the next run in the same log would inherit it
 * and never record its own, because it is written once and never moved.
 */
export function runEnded(_state: RunState, base: RunState): RunState {
  const { previousMaxLife: _previous, rowDeadline: _kept, groundPauses: _pauses, rowPromptRetries: _retries, ...ended } = base
  void [_previous, _kept, _pauses, _retries]
  return {
    ...ended,
    phase: 'idle',
    claims: 0,
    claimedAt: null,
    startedAt: null,
    endingBudgetReached: false,
    weekAtStart: null,
    overran: null,
    stopped: null,
    grounded: null,
    nothingFits: null,
  }
}

/**
 * §6 rule 1, at its narrowest: `phase` moves here and nowhere else. A hold
 * belongs to `Holding`, so leaving it drops the instant with it.
 */
export function phaseEntered(state: RunState, base: RunState, event: EventOf<'phase.entered'>): RunState {
  return {
    ...base,
    phase: event.phase,
    previousPhase: event.from,
    holdUntil: event.phase === 'holding' ? state.holdUntil : null,
    /**
     * The same shape as the hold above: an escalation belongs to
     * `Escalating`, and leaving drops it. `Stuck` keeps it, because that is
     * the state the recap leads with and the answer is why it is there.
     */
    escalation:
      event.phase === 'escalating' || event.phase === 'stuck' ? state.escalation : null,
    /**
     * F-15 — the sleep has been read, so it stops being true of the run.
     * A permanent flag would send it round `Recovering` on every tick,
     * which is the mistake `unadopted` was written to avoid.
     */
    sleptThrough: event.phase === 'recovering' ? null : state.sleptThrough,
  }
}

/**
 * **Row 36 — a logged hold closes the `window-exhausted` it said.** The
 * prompt goes before this line (F-12, speak before sleeping), so until it
 * is here the ask row is what tells a successor the hold was already
 * announced; `hold` reads it through `askAgain`. Once the hold is logged
 * the question is spent, and the next hold is a fresh one that says so
 * again — which is what every hold did before the row was read.
 */
export function runHeld(state: RunState, base: RunState, event: EventOf<'run.held'>): RunState {
  return {
    ...base,
    holdUntil: event.until,
    ...(event.why === 'window-full'
      ? { asked: askForgotten(state.asked, 'window-exhausted') }
      : {}),
  }
}

export function machineSlept(_state: RunState, base: RunState, event: EventOf<'machine.slept'>): RunState {
  return { ...base, sleptThrough: event.gap }
}

export function workspaceSettled(
  _state: RunState,
  base: RunState,
  event: EventOf<'workspace.settled'>,
): RunState {
  return { ...base, settled: { dirty: event.dirty, push: event.push, at: event.at } }
}
