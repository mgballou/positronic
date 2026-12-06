/**
 * Minting an `EventId`, which the core cannot do.
 *
 * `decide` is pure, so it returns `EventDraft` — an `Event` with no id — and
 * the shell stamps it on the way into the log (§2, §4).
 */

import { eventId } from '@positronic/deciding'
import type { Event, EventDraft, EventId } from '@positronic/deciding'

import { InvalidOrdinal } from './errors.js'

/**
 * Twelve digits. Fixed width is what makes string order agree with number
 * order, and twelve is past any run: a night that appended one event a
 * millisecond for thirty years would still be inside it.
 */
export const EVENT_ID_WIDTH = 12

/**
 * The id of the `ordinal`-th event in a log, counting from one.
 *
 * Three properties are wanted, and a zero-padded line number is the cheapest
 * thing that has all three.
 *
 * - **Stable across a replay.** The id is written into the line, so a replay
 *   reads back the id the event was appended with. Nothing re-derives it on
 *   the way out, and a log replayed twice yields the same ids because it is
 *   the same bytes. Re-deriving would agree anyway: the n-th line is the n-th
 *   id, from the file alone, with no state carried across the crash.
 * - **Monotonic within a log.** The n-th append is always larger than the
 *   (n-1)-th, so `causedBy` points strictly backwards and sorting the ids
 *   sorts the log.
 * - **No randomness.** Not a UUID, not a hash of a clock reading. There is no
 *   random source anywhere on this path, so there is none to leak into
 *   anything the core can see — and the core, which may not read a clock or a
 *   random source at all, never mints one in the first place.
 *
 * Uniqueness is scoped to one log, which is one run: §9 is one append-only
 * file per run. That is already the scope of `causedBy`, which points at an
 * event in the same run and nowhere else.
 */
export function sequentialEventId(ordinal: number): EventId {
  if (!Number.isInteger(ordinal)) throw InvalidOrdinal.notWhole(ordinal)
  if (ordinal < 1) throw InvalidOrdinal.belowOne(ordinal)
  return eventId(String(ordinal).padStart(EVENT_ID_WIDTH, '0'))
}

/** Put the id back on a draft, reconstructing the union member it came from. */
export function stamp(draft: EventDraft, id: EventId): Event {
  /**
   * No assertion is needed and none is written. `EventDraft` is `Event` with
   * `id` removed, distributed member by member, so restoring `id` reconstructs
   * exactly one member and the compiler follows it — which is the point of
   * declaring the draft type beside the union rather than hand-writing it.
   */
  return { ...draft, id }
}
