import { describe, expect, it } from 'vitest'

import {
  AGENT_NAME_MAX,
  decodeTerminalId,
  resolveAgent,
  terminalId,
  whyNotAnAgentName,
} from '../src/agent.js'
import { agentName } from '../src/primitives.js'

describe('agent name validation', () => {
  it('explains why an empty name cannot start', () => {
    expect(whyNotAnAgentName('')).toBe('an agent name cannot be empty')
  })

  it('reports the length when herdr name limit is exceeded', () => {
    const name = 'a'.repeat(AGENT_NAME_MAX + 1)

    expect(whyNotAnAgentName(name)).toBe(
      `${AGENT_NAME_MAX + 1} characters, and herdr caps an agent name at ${AGENT_NAME_MAX}`,
    )
  })

  it('explains the accepted shape for an invalid name', () => {
    expect(whyNotAnAgentName('Not-an-agent')).toBe('"Not-an-agent" is not [a-z][a-z0-9_-]{0,31}')
  })

  it('accepts a 32-character name at the limit', () => {
    const name = `a${'9_-'.repeat(10)}9`

    expect(name).toHaveLength(AGENT_NAME_MAX)
    expect(whyNotAnAgentName(name)).toBeNull()
  })

  it('rejects a sixteen-digit pane id that cannot safely represent a time', () => {
    expect(decodeTerminalId(terminalId('term_ffffffffffffffff'))).toBeNull()
  })

  it('keeps the first pane when equally ranked panes both have unreadable ids', () => {
    const name = agentName('the-assistant')
    const first = { name, terminalId: terminalId('first'), state: 'idle' as const }
    const second = { name, terminalId: terminalId('second'), state: 'idle' as const }

    const result = resolveAgent(name, [first, second])

    expect(result.kind).toBe('ambiguous')
    expect(result.kind === 'ambiguous' ? result.ref.terminalId : null).toBe(first.terminalId)
  })

  it('ranks an unreadable pane after a valid pane when compared first', () => {
    const name = agentName('the-assistant')
    const unreadable = { name, terminalId: terminalId('first'), state: 'idle' as const }
    const readable = { name, terminalId: terminalId('term_1'), state: 'idle' as const }

    const result = resolveAgent(name, [unreadable, readable])

    expect(result.kind === 'ambiguous' ? result.ref.terminalId : null).toBe(readable.terminalId)
  })
})
