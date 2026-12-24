import type { RunState } from './event.js'
import { duration, hours, since } from './primitives.js'
import type { Duration } from './primitives.js'

/** Give the run half its original span again to finish. */
export const MAX_LIFE_OF_A_SPAN = 1.5

/** Use a day when the run has no positive span. */
export const MAX_LIFE_UNBOUNDED: Duration = hours(24)

export function maxLifeOf(state: RunState): Duration {
  const span = state.deadline === null || state.startedAt === null ? 0 : since(state.deadline, state.startedAt)
  const current = span > 0 ? duration(Math.round(span * MAX_LIFE_OF_A_SPAN)) : MAX_LIFE_UNBOUNDED
  return duration(Math.max(current, state.previousMaxLife ?? 0))
}
