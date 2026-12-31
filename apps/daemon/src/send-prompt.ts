import { agentName, instant, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import type { Event, EventDraft, PromptKind } from '../../../packages/deciding/src/index.js'
import type { PromptSlots } from '../../../packages/deciding/src/prompt.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { HelperStartError } from './helper-start.js'

export type PromptCause = Pick<Extract<EventDraft, { readonly kind: 'prompt.sent' }>, 'origin' | 'causedBy'>

const FROM_THE_DAEMON: PromptCause = { origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null }

export type PromptToSend = {
  readonly append: (event: EventDraft) => Promise<unknown>
  readonly clock: () => number
  readonly prompt: PromptKind
  /** Who the prompt is for. `send` may name another: a desk prompt can go to a helper. */
  readonly to: string
  readonly slots: PromptSlots
  /** Defaults to the daemon's start-and-supervise rule and no cause. */
  readonly cause?: PromptCause
  /** Puts the text into the pane, and names who took it when that is not `to`. */
  readonly send: () => Promise<string | void>
  /** What `prompt.undelivered` says of a throw; its message unless given. */
  readonly why?: (error: unknown) => string
}

export type PromptOutcome = { readonly kind: 'sent' } | { readonly kind: 'undelivered'; readonly error: unknown }

/**
 * What the log says once a prompt landed. The nudge is recorded too: `quietOf` counts `task.nudged`, not the prompt.
 * So is the wrap-up, which a run asks for once per row by its `task.wrap_up_asked`.
 */
function landed(
  input: Pick<PromptToSend, 'prompt' | 'to' | 'slots'> & { readonly cause: PromptCause; readonly at: number }, assumed: boolean,
): readonly EventDraft[] {
  const { prompt, to, slots, cause } = input, at = instant(input.at)
  return [
    ...(prompt === 'quiet-task' ? [{ at, kind: 'task.nudged' as const, task: taskId(to), attempt: 1 as const, ...cause }] : []),
    ...(prompt === 'wrap-up' ? [{ at, kind: 'task.wrap_up_asked' as const, task: taskId(to), cutoff: instant(Date.parse(slots['cutoff'] ?? '')), ...cause }] : []),
    { at, kind: 'prompt.sent', prompt, to: agentName(to), slots, ...cause, ...(assumed ? { assumed: true as const } : {}) },
  ]
}

/**
 * **The only way the daemon puts a prompt into a pane.** It writes `prompt.putting`, sends, then
 * writes how it went, so a daemon killed in between leaves a line that `settleLeftoverPrompts`
 * reads when the run is opened again.
 *
 * A failed send is logged and returned, never thrown. A failed append throws: after the send it
 * must not read as undelivered, because the pane has the prompt.
 */
export async function sendPromptOnce(input: PromptToSend): Promise<PromptOutcome> {
  const { append, clock, prompt, slots, cause = FROM_THE_DAEMON } = input
  await append({ at: instant(clock()), kind: 'prompt.putting', prompt, to: agentName(input.to), slots, ...cause })
  let to = input.to
  try {
    to = await input.send() ?? to
  } catch (error) {
    await append({
      at: instant(clock()), kind: 'prompt.undelivered', prompt,
      to: agentName(error instanceof HelperStartError ? error.helper : to),
      ...(prompt === 'agent-blocked' || cause.causedBy !== null ? { causedBy: cause.causedBy } : {}),
      why: input.why?.(error) ?? (error instanceof Error ? error.message : String(error)),
    })
    return { kind: 'undelivered', error }
  }
  for (const event of landed({ prompt, to, slots, cause, at: clock() }, false)) await append(event)
  return { kind: 'sent' }
}

type Intent = Extract<Event, { readonly kind: 'prompt.putting' }>

/** The intents no outcome followed, oldest first. A helper can take a desk prompt, so an outcome with another `to` still counts. */
function leftoverIntents(events: readonly Event[]): readonly Intent[] {
  const open: Intent[] = []
  for (const event of events) {
    if (event.kind === 'prompt.putting') open.push(event)
    if (event.kind !== 'prompt.sent' && event.kind !== 'prompt.undelivered') continue
    const matches = (intent: Intent) => intent.prompt === event.prompt &&
      (event.causedBy === undefined || intent.causedBy === event.causedBy)
    const same = open.findIndex(intent => matches(intent) && intent.to === event.to)
    const at = same === -1 ? open.findIndex(matches) : same
    if (at !== -1) open.splice(at, 1)
  }
  return open
}

/**
 * **A prompt a dead daemon was putting counts as one that landed.** The pane most likely has it,
 * so each leftover intent gets the lines its send would have written, marked `assumed`. Call it
 * before the reopened run's first tick. Returns how many it settled.
 */
export async function settleLeftoverPrompts(log: Pick<EventLog, 'append' | 'events'>, at: number): Promise<number> {
  const events = await log.events()
  const leftover = leftoverIntents(events)
  for (const intent of leftover) {
    const said = events.slice(events.indexOf(intent)).filter((event) => 'task' in event && String(event.task) === String(intent.to)).map(({ kind }) => kind)
    const lines = landed({
      prompt: intent.prompt, to: String(intent.to), slots: intent.slots ?? {}, cause: { origin: intent.origin, causedBy: intent.causedBy }, at,
    }, true)
    for (const line of lines) if (line.kind === 'prompt.sent' || !said.includes(line.kind)) await log.append(line)
  }
  return leftover.length
}
