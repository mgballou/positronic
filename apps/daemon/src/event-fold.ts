/**
 * **A fold over the run log that reads each event once.** The loop asks the same questions of the
 * whole log every second, and a long run's log holds 100,000 events, so a fold that starts over on
 * each tick costs more the longer the run goes on.
 *
 * The cached log hands out the same event objects until it reads the file again, and its array only
 * ever grows at the end. So a fold keeps its state against the first event, and goes on from where
 * it stopped while the last event it read is still in its place. After a new read of the file, or
 * for a shorter array, it starts over.
 *
 * The state is kept and changed by the next call: copy what outlives the call or is changed.
 */
export function eventFold<Item extends object, State>(
  start: () => State,
  step: (state: State, event: Item, index: number) => void,
): (events: readonly Item[]) => State {
  const kept = new WeakMap<Item, { readonly state: State; readonly count: number; readonly last: Item }>()
  return (events) => {
    const first = events[0], last = events.at(-1)
    if (first === undefined || last === undefined) return start()
    const held = kept.get(first)
    const goesOn = held !== undefined && events[held.count - 1] === held.last
    if (goesOn && held.count === events.length) return held.state
    const state = goesOn ? held.state : start()
    // A step that throws leaves nothing half-folded behind.
    kept.delete(first)
    for (let index = goesOn ? held.count : 0; index < events.length; index += 1) step(state, events[index]!, index)
    kept.set(first, { state, count: events.length, last })
    return state
  }
}
