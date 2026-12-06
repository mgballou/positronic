/**
 * The shape every handler in `reduce/` has, and the table type that makes the
 * set of handlers exhaustive.
 *
 * A handler gets the state before the event, `base` — that same state with the
 * event already appended to `recent` — and the event narrowed to its own kind.
 * Most handlers spread `base` and read `state`; a handler that changes nothing
 * returns `base`, so even an event that projects nothing is kept in `recent`.
 */

import type { Event, RunState } from '../event.js'

export type EventKind = Event['kind']

export type EventOf<K extends EventKind> = Extract<Event, { readonly kind: K }>

export type Fold<K extends EventKind> = (state: RunState, base: RunState, event: EventOf<K>) => RunState

/** One handler per event kind. A kind with no handler, or a handler with no kind, fails to compile. */
export type Folds = { readonly [K in EventKind]: Fold<K> }

/** The handler for every kind that projects nothing. */
export function unchanged(_state: RunState, base: RunState): RunState {
  return base
}
