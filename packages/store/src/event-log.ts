/**
 * §8, §9 — the `EventLog` seam, declared where the shell needs it.
 *
 * Two methods, because the log is the state and there are exactly two things
 * to do with a state that is a fold: add to it, and rebuild it. Nothing here
 * edits, deletes, compacts or rewrites, and no adapter may add a method that
 * does — §9's *nothing rewrites history* is a property of the interface first
 * and of each adapter second.
 */

import type { Event, EventDraft, RunState } from '@positronic/deciding'

export interface EventLog {
  /** Read the append-only records for reports that do not need a projection. */
  events(): Promise<readonly Event[]>
  /**
   * Stamp `draft` with the log's next `EventId` and make it durable.
   *
   * Resolves once the event will survive a crash, not merely once it has been
   * handed to the platform — the daemon acts on what it has appended, so an
   * append that resolves early lets it act on a decision the log then forgets.
   *
   * The stamped `Event` comes back because the caller needs its id: the next
   * event it emits names this one in `causedBy`, which is how §9's *"why did
   * it do that"* stays answerable.
   */
  append(draft: EventDraft): Promise<Event>

  /**
   * Fold the whole log onto `seed` and hand back the projection.
   *
   * `seed` is a whole `RunState` rather than a `RunSeed` so that resuming from
   * a snapshot is the same call as starting from nothing — see the note on
   * snapshots in `file-event-log.ts`.
   *
   * §9: a truncated final line is expected rather than corruption. It is
   * dropped, and `RunState.droppedTail` records that it was.
   */
  replay(seed: RunState): Promise<RunState>
}
