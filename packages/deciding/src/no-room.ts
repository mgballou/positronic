import type { Instant, TaskId } from './primitives.js'

/**
 * **What makes one refusal a different refusal from the last.**
 *
 * `run.no_room` is written when a row's reason changes and not on each tick
 * that repeats it. The reason is the refusal's name and what names it: which
 * pool, which limit holds the pool, which lock and which task holds that lock.
 * The headroom, the commitment, the shortfall and the points a pool is
 * overdrawn move with every reading; a log line for each of them is a pile
 * that hides the changes.
 */
export function refusalKey(refusal: {
  readonly why: string
  readonly detail?: string
  readonly pool?: string | undefined
  readonly heldBy?: string | undefined
  /** Lines written before this field carry none. */
  readonly holder?: { readonly lock: string; readonly task: string } | null
}): string {
  return JSON.stringify([
    refusal.why,
    ...(refusal.detail === undefined ? [] : [refusal.detail]),
    refusal.pool ?? null,
    refusal.heldBy ?? null,
    !refusal.holder ? null : [String(refusal.holder.lock), String(refusal.holder.task)],
  ])
}

/** The refusal last written for a waiting row, as the fold keeps it. */
export type WrittenRefusal = {
  readonly task: TaskId
  /** `refusalKey` of the event, which the next tick compares its own against. */
  readonly key: string
  readonly why: string
  readonly shortfall: number
  /** When the event was written: the start of this reason. */
  readonly at: Instant
}
