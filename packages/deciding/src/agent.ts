/**
 * §13.1 — resolving the agent, when more than one carries the name.
 *
 * His rule, and it is better than failing on ambiguity: *"are they active or
 * idle? check timestamps, for how long? wake the most recent one."* Two panes
 * answering to one name is a nuisance, not an emergency, and the newest live
 * one is almost always the right target.
 */

import type { AgentName, Brand, Instant } from './primitives.js'
import { instant } from './primitives.js'
import { AGENT_NAME_MAX, HELPER_INFIX, helperPrefixFor } from './names.js'

/**
 * `term_<13 hex digits>`. Verified 23 August against four independently known
 * starts: it decodes to **microseconds since epoch**, which is the pane's
 * creation time.
 */
export type TerminalId = Brand<string, 'TerminalId'>

/**
 * The constructor validates only that there is a string. Whether it is a
 * *readable* terminal id is `decodeTerminalId`'s answer, and an unreadable one
 * is a real case — §13.1 ranks it last rather than refusing it.
 */
export function terminalId(id: string): TerminalId {
  return brandTerminalId(id)
}

/** A brand is phantom; no guard witnesses it. The one `as` this module needs. */
const brandTerminalId = (id: string): TerminalId => id as TerminalId

const TERMINAL_ID = /^term_([0-9a-f]{1,16})$/i

/**
 * The pane's **creation** time, and nothing else. §13.1 states the limit
 * plainly: `state_change_seq` is a monotonic counter rather than a clock, so
 * *"how long has it been idle"* is not answerable from the agent record. This
 * ranks on when a pane was born, not on when it last did something.
 */
export function decodeTerminalId(id: TerminalId): Instant | null {
  const m = TERMINAL_ID.exec(id)
  if (m === null) return null

  const hex = m[1]
  if (hex === undefined) return null

  const micros = Number.parseInt(hex, 16)
  if (!Number.isFinite(micros)) return null
  /** Past this a hex id no longer round-trips through a double, so it is not a time. */
  if (micros > Number.MAX_SAFE_INTEGER) return null

  return instant(Math.floor(micros / 1000))
}

/* ------------------------------------------------------- herdr's name rule -- */

/** herdr's cap, and the reason a derived name has to be trimmed rather than appended. */
export { AGENT_NAME_MAX }

/**
 * What `helperName` puts between the assistant's name and the slug. It lives
 * here for the same reason `AGENT_NAME_MAX` does: the claim-time sweep has to
 * tell a helper from a task, and `sweep.ts` importing the helper module would
 * close a cycle through `config.ts`.
 */
export { HELPER_INFIX }

/** Whether `name` is one `helperName` gives for this assistant. */
export const isHelperName = (assistant: AgentName, name: string): boolean =>
  name.startsWith(helperPrefixFor(assistant))

/**
 * herdr's own rule for an agent name, in one place.
 *
 * It was written twice — the adapter's `AGENT_NAME` and `helper.ts`'s
 * `AGENT_NAME_MAX` — and the two copies were never the problem. The problem was
 * that the rule was reachable only from the adapter, so the *only* moment
 * anything asked whether a name was startable was inside `harness.start()`, one
 * call away from the pane. A task id is an agent name, and that made a typo in a
 * queue row a harness failure at 04:10 rather than a queue defect at load.
 *
 * So it lives here, in `core`, where the workspace reader can reach it too.
 */
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/

/**
 * Why this string cannot be started as an agent, or `null` when it can.
 *
 * The sentence names the length, because length is what is wrong nearly every
 * time and it is the one fact a person cannot see by looking at the row.
 * `a-second-template-for-concept-art` is 33 characters and reads perfectly
 * well; `threejs-merge-the-nights-branches` is 33 and cost the run of
 * 24 August the same way.
 */
export function whyNotAnAgentName(name: string): string | null {
  if (name.length === 0) return 'an agent name cannot be empty'
  if (name.length > AGENT_NAME_MAX)
    return `${name.length} characters, and herdr caps an agent name at ${AGENT_NAME_MAX}`
  if (!AGENT_NAME.test(name)) return `${JSON.stringify(name)} is not [a-z][a-z0-9_-]{0,31}`
  return null
}

export const AGENT_LIFECYCLES = ['idle', 'working', 'done', 'blocked'] as const
export type AgentLifecycle = (typeof AGENT_LIFECYCLES)[number]

export type AgentRecord = {
  readonly name: AgentName
  readonly terminalId: TerminalId
  readonly state: AgentLifecycle
}

export type AgentRef = {
  readonly name: AgentName
  readonly terminalId: TerminalId
  readonly createdAt: Instant | null
}

export type Resolution =
  | { readonly kind: 'one'; readonly ref: AgentRef }
  /** Still wakes `ref`. The losers travel with it so the recap can say so. */
  | {
      readonly kind: 'ambiguous'
      readonly ref: AgentRef
      readonly alsoNamed: readonly AgentRef[]
    }
  | { readonly kind: 'not-found' }

/**
 * `idle` takes a prompt cleanly, `working` queues behind the current turn, and
 * `done` is a finished session that may have nothing left to do. The table is
 * already in the agent repo's automation notes; this is it, as data.
 */
const TIER: Readonly<Record<AgentLifecycle, number>> = {
  idle: 0,
  working: 1,
  done: 2,
  /**
   * Last, and last is not absent. It reaches the sort only when every pane
   * carrying the name is blocked — see `resolveAgent`.
   */
  blocked: 3,
}

const refOf = (a: AgentRecord): AgentRef => ({
  name: a.name,
  terminalId: a.terminalId,
  createdAt: decodeTerminalId(a.terminalId),
})

/**
 * **It always wakes one, and it always records the ambiguity.** Duplicate names
 * are a symptom worth surfacing, and never a reason to drop a night.
 */
export function resolveAgent(name: AgentName, agents: readonly AgentRecord[]): Resolution {
  const named = agents.filter((a) => a.name === name)

  /**
   * **A blocked pane ranks last. It is not absent.**
   *
   * This dropped `blocked` outright and answered `not-found`, on the reasoning
   * that herdr refuses a blocked agent before it writes a byte — true of
   * *prompting* one, and read here as a fact about the pane. It is not. The
   * pane is there, and saying it is not made it invisible to every caller that
   * wanted to look at it rather than talk to it.
   *
   * That cost the night of 2 September. Three agents wrote their sentinels and
   * then sat on a dialog. `#observeTask` asks `resolve` for a ref before it
   * reads `status`, so it got `not-found` and returned: no lifecycle was read,
   * no `pane-painted`, no `cost.measured`. `#retire` asks the same question and
   * got the same answer, so none of the three panes was closed — twenty-one
   * sentinels, eighteen `agent.retired`, and no fault of any kind in the log. A
   * person found them by listing herdr by hand at 01:56.
   *
   * So a live pane always outranks a blocked one and nothing about prompting
   * changes, but when the blocked pane is the only one carrying the name, the
   * caller is told about it and decides for itself. `not-found` is reserved for
   * what it says: nothing answers to this name.
   */
  const live = named.filter((a) => a.state !== 'blocked')
  const candidates = live.length > 0 ? live : named
  if (candidates.length === 0) return { kind: 'not-found' }

  const ranked = [...candidates].sort((a, b) => {
    const tier = TIER[a.state]
    const otherTier = TIER[b.state]
    if (tier !== otherTier) return tier - otherTier

    const born = decodeTerminalId(a.terminalId)
    const otherBorn = decodeTerminalId(b.terminalId)
    if (born === null && otherBorn === null) return 0
    if (born === null) return 1
    if (otherBorn === null) return -1
    return otherBorn - born
  })

  const [winner, ...losers] = ranked
  if (winner === undefined) return { kind: 'not-found' }

  return losers.length === 0
    ? { kind: 'one', ref: refOf(winner) }
    : { kind: 'ambiguous', ref: refOf(winner), alsoNamed: losers.map(refOf) }
}
