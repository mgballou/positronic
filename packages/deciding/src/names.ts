import type { AgentName } from './primitives.js'
import { agentName } from './primitives.js'

export const AGENT_NAME_MAX = 32
export const HELPER_INFIX = '-helper-'
export const INSTANCE_NAME_MAX = AGENT_NAME_MAX - HELPER_INFIX.length - 1
export const INSTANCE_NAME_PATTERN = new RegExp(`^[a-z][a-z0-9_-]{0,${INSTANCE_NAME_MAX - 1}}$`)

export const isInstanceName = (value: unknown): value is string =>
  typeof value === 'string' && INSTANCE_NAME_PATTERN.test(value)

export type DerivedNames = {
  readonly chatPane: string
  readonly runPane: string
  readonly helperPrefix: string
  readonly schedulerJobPrefix: string
  readonly recallIndexJobLabel: string
  readonly askingSkillName: string
}

/** Every machine-facing name owned by an instance starts with its one name. */
export const namesFor = (name: string): DerivedNames => ({
  chatPane: name,
  runPane: `${name}-runner`,
  helperPrefix: `${name}${HELPER_INFIX}`,
  schedulerJobPrefix: `dev.positronic.${name}.`,
  recallIndexJobLabel: `dev.positronic.${name}.recall-index`,
  askingSkillName: `asking-${name}`,
})

const clean = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')

/**
 * How much of a long assistant's name a helper keeps. An assistant of 24
 * characters or more leaves no room for `-helper-` and a subject, so its
 * helpers name a stem of it, the infix and a four-character subject hash:
 * 20 + 8 + 4 fills `AGENT_NAME_MAX` exactly.
 */
const LONG_ASSISTANT_STEM = AGENT_NAME_MAX - HELPER_INFIX.length - 4

/** What every helper name for this assistant starts with. */
export const helperPrefixFor = (assistant: string): string =>
  assistant.length + HELPER_INFIX.length < AGENT_NAME_MAX
    ? `${assistant}${HELPER_INFIX}`
    : `${assistant.slice(0, LONG_ASSISTANT_STEM)}${HELPER_INFIX}`

const hash32 = (text: string): number => {
  let hash = 2166136261
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  return hash >>> 0
}

/** Make a bounded helper name from the instance, subject and optional scope. */
export function helperName(assistant: AgentName, slug: string, scope?: string): AgentName {
  if (scope !== undefined) slug = `${hash32(scope).toString(36)}-${slug}`
  const room = AGENT_NAME_MAX - assistant.length - HELPER_INFIX.length
  if (room <= 0) {
    // Never the assistant's own name: that is the chat pane's. Two subjects get two names.
    const subject = hash32(slug).toString(36).padStart(4, '0').slice(-4)
    return agentName(`${helperPrefixFor(assistant)}${subject}`)
  }

  const wanted = clean(slug)
  if (wanted.length <= room) return agentName(`${assistant}${HELPER_INFIX}${wanted}`)

  const cut = wanted.slice(0, room)
  const atSeparator = cut.lastIndexOf('-')
  const trimmed = atSeparator > room / 2 ? cut.slice(0, atSeparator) : cut
  return agentName(`${assistant}${HELPER_INFIX}${trimmed.replace(/-+$/, '')}`)
}
