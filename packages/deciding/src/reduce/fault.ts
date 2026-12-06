/** Faults, the escalation they open, and the answers that come back to it. */

import type { RunState } from '../event.js'
import type { EventOf } from './fold.js'
import { answered, askForgotten } from './helpers.js'

/**
 * §7 row 40 — a control file that will not parse is a `control-malformed`
 * fault, and one raised while an escalation is open is a malformed *answer*
 * to that escalation. Counting it is what makes *re-asked, once* a number.
 */
export function faultRaised(state: RunState, base: RunState, event: EventOf<'fault.raised'>): RunState {
  return {
    ...base,
    /**
     * **Re-raising a condition that is already standing continues it; it
     * does not start it over.** `attempts` and `since` are kept, so the
     * retry budget is spent rather than reset.
     *
     * Without this, any fault whose own retry re-triggers it counted from
     * zero on every tick and §6.1's *"retries exhausted → Escalating"* was
     * unreachable. M4-08 measured it: eight raises in forty-five seconds
     * against a budget of two, `attempts` holding zero throughout, and the
     * run never escalating. That is the nine failed heartbeat attempts of
     * 23 August with the ceiling taken off.
     *
     * A **different** fault replaces the standing one, because that is a
     * new condition and its budget is its own.
     */
    fault:
      state.fault !== null && state.fault.fault.kind === event.fault.kind
        ? { ...state.fault, fault: event.fault }
        : { fault: event.fault, since: event.at, attempts: [] },
    faults: [...state.faults, { fault: event.fault, at: event.at }],
    escalation:
      state.escalation !== null && event.fault.kind === 'control-malformed'
        ? { ...state.escalation, malformed: state.escalation.malformed + 1 }
        : state.escalation,
  }
}

export function faultRetried(state: RunState, base: RunState, event: EventOf<'fault.retried'>): RunState {
  return state.fault === null
    ? base
    : {
        ...base,
        fault: { ...state.fault, attempts: [...state.fault.attempts, event.attempt] },
      }
}

export function faultCleared(_state: RunState, base: RunState, event: EventOf<'fault.cleared'>): RunState {
  if (event.why === 'A successful task start cleared the non-harness start-failure streak' &&
    _state.escalation?.prompt === 'recover-unknown-state') {
    // A successful start is the concrete recovery condition for the
    // non-harness dispatch streak; close that prompt so a future streak opens anew.
    // Other clear events must not silently answer an escalation.
    return { ...base, fault: null, escalation: null }
  }
  return _state.phase === 'escalating'
    ? { ...base, fault: null, escalation: null }
    : { ...base, fault: null }
}

/**
 * Still faulted, now escalating. §6.1: an unhandled condition is a handoff.
 * A second `fault.escalated` while one is open is §7 row 40's re-ask rather
 * than a new escalation, so the answers already on it are kept.
 */
export function faultEscalated(
  state: RunState,
  base: RunState,
  event: EventOf<'fault.escalated'>,
): RunState {
  return {
    ...base,
    escalation:
      state.escalation === null
        ? {
            since: event.at,
            id: event.id,
            prompt: event.prompt,
            asks: 1,
            malformed: 0,
            answers: [],
          }
        : { ...state.escalation, asks: state.escalation.asks + 1 },
    /**
     * F-52 — a fresh escalation starts a fresh delivery record.
     *
     * Without this a kind that landed once, hours earlier, would count as
     * delivered for every escalation after it, and the one that never
     * reached her would never be put again.
     */
    asked: state.escalation === null ? askForgotten(state.asked, event.prompt) : state.asked,
  }
}

/**
 * §6.2 — *"she cannot mutate state directly."* An answer is recorded as an
 * answer and changes nothing else; `decide` reads which one arrived first
 * and what the run does about it. An answer with no escalation open answers
 * nothing and is kept only in `recent`.
 */
export function recoveryAccepted(
  _state: RunState,
  base: RunState,
  event: EventOf<'recovery.accepted'>,
): RunState {
  const heard = answered(base, {
    kind: 'recovered',
    at: event.at,
    commands: event.commands,
    what: event.what,
  })
  const ask = heard.asked['queue-empty']
  return event.answers === 'queue-empty' && ask !== undefined
    ? {
        ...heard,
        asked: { ...heard.asked, 'queue-empty': { ...ask, answeredAt: event.at } },
      }
    : heard
}

export function recoveryRejected(
  _state: RunState,
  base: RunState,
  event: EventOf<'recovery.rejected'>,
): RunState {
  return answered(base, { kind: 'rejected', at: event.at, detail: event.detail })
}

export function recoveryStuck(_state: RunState, base: RunState, event: EventOf<'recovery.stuck'>): RunState {
  return answered(base, {
    kind: 'stuck',
    at: event.at,
    why: event.why,
    needsHim: event.needsHim,
  })
}
