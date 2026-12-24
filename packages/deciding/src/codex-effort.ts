/**
 * Whether Codex takes a row's reasoning effort, read from Codex's own model list.
 *
 * Each Codex model publishes its own levels, and the `codex` CLI starts with any
 * word: a wrong one fails only at the model request, in a pane that already holds a
 * seat. So the daemon asks Codex for its list and refuses the start instead.
 *
 * Pure: the daemon asks Codex, then passes the answer in.
 */

import { EFFORTS } from './config.js'
import type { ChosenAgent } from './task-agent.js'

/** Every hold this check writes starts with this, so its gate knows its own. */
const CODEX_EFFORT_HOLD_PREFIX = 'effort-codex'

export const isCodexEffortHold = (why: string): boolean => why.startsWith(`${CODEX_EFFORT_HOLD_PREFIX}:`)

/** Each model Codex lists, by its lower-cased name, with the efforts it publishes. */
export type CodexModels = ReadonlyMap<string, readonly string[]>

/**
 * Why Codex cannot start this model at this effort, or `null` when it can.
 *
 * A model Codex lists takes the levels listed for it. With no list to go by (Codex
 * did not answer, or does not list the model) only the levels every runner shares
 * pass: an unknown word is refused, never guessed at. An `envFile` or an `arm`
 * reaches another endpoint, which may serve the model with the shared levels too
 * when the list reports at least one level.
 */
export function whyCodexEffortCannotRun(
  chosen: Pick<ChosenAgent, 'model' | 'effort' | 'envFile' | 'arm'>,
  models: CodexModels | null,
): string | null {
  const { model, effort } = chosen
  if (effort === undefined) return null
  const refuse = (what: string): string => `${CODEX_EFFORT_HOLD_PREFIX}: ${what}`
  const listed = model === undefined
    // Codex's own default model: its name is not known here, so any listed level may be right.
    ? models === null ? undefined : [...new Set([...models.values()].flat())]
    : models?.get(model.toLowerCase())
  const name = model ?? "Codex's default model"

  if (listed === undefined) {
    if (EFFORTS.some((level) => level === effort)) return null
    const unread = models === null ? 'the Codex model list could not be read' : 'Codex does not list that model'
    return refuse(`${name} cannot start at reasoning effort ${effort}: ${unread}, so it takes only ${EFFORTS.join(', ')}`)
  }
  if (listed.length === 0) return refuse(`${name} does not take reasoning effort ${effort}; it lists no reasoning efforts`)
  const otherEndpoint = chosen.envFile !== undefined || chosen.arm !== undefined
  const takes = otherEndpoint ? [...new Set([...listed, ...EFFORTS])] : listed
  return takes.includes(effort) ? null : refuse(`${name} does not take reasoning effort ${effort}; it takes ${takes.join(', ')}`)
}
