import type { RunState } from './event.js'
import { duration, hours, mins, since } from './primitives.js'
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
