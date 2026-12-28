/** What the run said and whether it landed: prompts, recaps and open decisions. */

import type { RunState } from '../event.js'
import { exhaustedRowPrompt, isRowPrompt } from '../row-prompt-retry.js'
import type { EventOf } from './fold.js'
import { continuedFrom, recordAsk, settledPut } from './helpers.js'

function recordRowRefusal(state: RunState, event: EventOf<'prompt.undelivered'>): Pick<RunState, 'rowPromptRetries'> {
  if (!isRowPrompt(event.prompt)) return {}
  const task = state.running.find((row) => String(row.task.id) === event.to)?.task.id
  if (task === undefined) return {}
  const retries = state.rowPromptRetries ?? []
  const same = (entry: (typeof retries)[number]) => entry.task === task && entry.prompt === event.prompt
  const prior = retries.find(same)
  if (prior !== undefined && exhaustedRowPrompt(prior)) return {}
  return {
    rowPromptRetries: [
      ...retries.filter((entry) => !same(entry)),
      { task, prompt: event.prompt, attempts: (prior?.attempts ?? 0) + 1, lastAt: event.at, reportedAt: null },
    ],
  }
}

/**
 * The readings this names were **not** adopted, so they do not become the
 * run's readings. The event is the record that a read was discarded and
 * why, which is what §7 row 3 had no line for.
 */
export function promptUndelivered(
  state: RunState,
  base: RunState,
  event: EventOf<'prompt.undelivered'>,
): RunState {
  return {
    ...base,
    ...recordRowRefusal(state, event),
    undelivered: [
      ...state.undelivered,
      { prompt: event.prompt, to: event.to, why: event.why, at: event.at },
    ],
    /** F-52 — put, and it did not land. Counted so it can be put again. */
    asked: recordAsk(state.asked, event, false),
    putting: settledPut(state, event.prompt),
  }
}

/** Row 36 — in flight until its outcome is logged. Not an ask: the outcome is. */
export function promptPutting(state: RunState, base: RunState, event: EventOf<'prompt.putting'>): RunState {
  const retries = state.rowPromptRetries
  const blocked = event.prompt === 'agent-blocked' ? event.slots?.['failedRowPrompt'] : undefined
  return {
    ...base,
    putting: [...(state.putting ?? []), event.prompt],
    ...(blocked === undefined || retries === undefined ? {} : {
      rowPromptRetries: retries.map((retry) =>
        retry.prompt === blocked && retry.task === event.slots?.['agent'] ? { ...retry, reportedAt: retry.reportedAt ?? event.at } : retry),
    }),
  }
}

/** F-52 — put, and it landed. The run now waits rather than asking again. */
export function promptSent(state: RunState, base: RunState, event: EventOf<'prompt.sent'>): RunState {
  /**
   * The idle-pool ask is its own question: it marks its pool asked for this
   * idle stretch and leaves the lane's `queue-empty` ask untouched.
   */
  /** `slots` is absent on lines written before prompts carried them. */
  const idlePool = event.prompt === 'queue-empty' ? event.slots?.['idlePool'] : undefined
  if (idlePool !== undefined) {
    const asked = state.idlePoolsAsked ?? []
    return {
      ...base,
      idlePoolsAsked: asked.includes(idlePool) ? asked : [...asked, idlePool],
      putting: settledPut(state, event.prompt),
    }
  }
  return {
    ...base,
    ...continuedFrom(state, event),
    ...(!isRowPrompt(event.prompt) || state.rowPromptRetries === undefined ? {} : {
      rowPromptRetries: state.rowPromptRetries.filter((retry) =>
        retry.task !== String(event.to) || (event.prompt === 'quiet-task' && retry.prompt !== event.prompt)),
    }),
    ...(event.prompt === 'queue-refused' ? { pendingLoadRefusals: [] } : {}),
    asked: recordAsk(state.asked, event, true),
    putting: settledPut(state, event.prompt),
  }
}

/** Row 36 — open until a receipt closes it; `claimedOver` says why. */
export function recapPublishing(
  state: RunState,
  base: RunState,
  event: EventOf<'recap.publishing'>,
): RunState {
  // A retry must not restart the wait for a local receipt.
  const at = state.publishing?.kind === event.recap ? state.publishing.at : event.at
  return { ...base, publishing: { kind: event.recap, at, interrupted: false } }
}

/** A recap that exhausted retries is a standing write fault, visible to status and the scheduler. */
export function recapFailed(state: RunState, base: RunState, event: EventOf<'recap.failed'>): RunState {
  const fault = {
    kind: 'append-failed' as const,
    detail: `Recap ${event.recap} publication stopped after ${event.attempts} attempts: ${
      event.code === undefined ? '' : `${event.code}: `}${event.message}`,
  }
  return {
    ...base,
    fault: state.fault?.fault.kind === fault.kind
      ? { ...state.fault, fault }
      : { fault, since: event.at, attempts: [] },
    faults: [...state.faults, { fault, at: event.at }],
  }
}

/**
 * Two of these arrive for one recap: the daemon's own local publish, then
 * the receipt she writes back. The second only ever upgrades — a local-only
 * receipt after a published one cannot un-deliver it.
 */
export function recapPublished(
  state: RunState,
  base: RunState,
  event: EventOf<'recap.published'>,
): RunState {
  if (state.recap !== null && state.recap.kind !== event.recap) return base
  if (state.recap === null && state.publishing != null && state.publishing.kind !== event.recap) {
    return base
  }
  const recapFailurePrefix = `Recap ${event.recap} publication stopped after `
  const clearsRecapFault = state.fault?.fault.kind === 'append-failed' &&
    state.fault.fault.detail.startsWith(recapFailurePrefix)
  return {
    ...base,
    publishing: null,
    ...(clearsRecapFault ? { fault: null } : {}),
    recap: {
      kind: event.recap,
      at: state.recap?.at ?? event.at,
      localPath: state.recap?.localPath ?? event.receipt.localPath,
      delivered: (state.recap?.delivered ?? false) || event.receipt.kind === 'published',
      /**
       * F-40. Everything that reaches here through `Control` is somebody
       * replying; the one `recap.published` the daemon appends for itself
       * carries `THE_MACHINE`, which is a `core` origin and is not a reply.
       */
      answered: (state.recap?.answered ?? false) || event.origin.kind !== 'core',
    },
  }
}

export function decisionOpened(
  state: RunState,
  base: RunState,
  event: EventOf<'decision.opened'>,
): RunState {
  return {
    ...base,
    openDecisions: state.openDecisions.some((d) => d.id === event.decision.id)
      ? state.openDecisions
      : [...state.openDecisions, event.decision],
  }
}

export function decisionClosed(
  state: RunState,
  base: RunState,
  event: EventOf<'decision.closed'>,
): RunState {
  return {
    ...base,
    openDecisions: state.openDecisions.filter((d) => d.id !== event.decision.id),
  }
}
