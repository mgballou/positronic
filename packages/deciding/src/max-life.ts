import type { RunState } from './event.js'
import { addTo, duration, hours, instant, mins, since } from './primitives.js'
import type { Duration, Instant } from './primitives.js'

/**
 * The deadline closes admission and starts one grace period for all running
 * rows. Anchor it to the lane clock so a late tick or restart cannot extend it.
 * A short lane gets the same grace as a long one.
 */
export const WRAP_UP_GRACE = mins(30)

/** How long a pane that refused the wrap-up waits before the next ask: six asks in the grace, not one a tick. */
export const WRAP_UP_RETRY = mins(5)

/**
 * The diagnostic backstop allows half a lane span beyond normal closure.
 * A poll just after the cutoff is an ordinary deadline, even on a short lane.
 */
export const MAX_LIFE_OF_A_SPAN = 1.5

/** Use a day when the run has no positive span. */
export const MAX_LIFE_UNBOUNDED: Duration = hours(24)

export function maxLifeOf(state: RunState): Duration {
  const span = state.deadline === null || state.startedAt === null ? 0 : since(state.deadline, state.startedAt)
  const current = span > 0 ? duration(Math.round(span * MAX_LIFE_OF_A_SPAN) + WRAP_UP_GRACE) : MAX_LIFE_UNBOUNDED
  return duration(Math.max(current, state.previousMaxLife ?? 0))
}

/** The cutoff running rows wrap up at: `run until` never takes time from a row that already runs. `null` is none. */
export const rowDeadlineOf = (state: { readonly deadline?: Instant | null; readonly rowDeadline?: Instant | null }): Instant | null =>
  state.rowDeadline === undefined ? state.deadline ?? null : state.rowDeadline

export type Pause = { readonly from: Instant; readonly until: Instant }

export type GroundClock = {
  readonly grounded?: { readonly at: Instant } | null
  readonly stopped?: { readonly at: Instant } | null
  readonly groundPauses?: readonly Pause[]
}

export const isGrounded = (run: GroundClock): boolean => run.grounded != null && run.stopped == null

/** Count the union, clipped to the clock being paused. */
export function pausedTime(pauses: readonly Pause[], from: Instant, until: Instant): Duration {
  if (pauses.length === 0 || until <= from) return duration(0)
  let reached = from
  let elapsed = 0
  for (const pause of [...pauses].sort((a, b) => a.from - b.from)) {
    const begin = Math.max(reached, pause.from)
    const end = Math.min(pause.until, until)
    if (end <= begin) continue
    elapsed += end - begin
    reached = instant(end)
  }
  return duration(elapsed)
}

export function groundPauses(run: GroundClock, now: Instant): readonly Pause[] {
  const previous = run.groundPauses ?? []
  return isGrounded(run) && run.grounded != null
    ? [...previous, { from: run.grounded.at, until: now }]
    : previous
}

export const activeTimeSince = (from: Instant, run: GroundClock, now: Instant): number =>
  now - from - pausedTime(groundPauses(run, now), from, now)

/** The lane still closes admission on time. Its in-flight rows keep the time they lost to a hold. */
export function runningCutoff(state: RunState, now: Instant): Instant | null {
  const deadline = rowDeadlineOf(state)
  if (deadline === null || state.running.length === 0) return deadline
  const pauses = groundPauses(state, now)
  if (pauses.length === 0) return deadline
  const oldest = state.running.reduce((since, row) => row.since < since ? row.since : since, now)
  return addTo(deadline, pausedTime(pauses, oldest, now))
}
