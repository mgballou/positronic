/**
 * **FM-US-07: the chat pane answers machine prompts at full context.**
 *
 * 20 September: the chat pane took 63% of all Claude spend, and 78% of its
 * cost was re-reading its own context. The rule: machine prompts go to
 * short-lived helpers. The deciding package has no chat destination at all; a
 * mechanical prompt goes to a helper on its first attempt, and a desk prompt
 * the pane keeps refusing goes to one after `HELPER_AFTER_REFUSALS`.
 */

import { describe, expect, it } from 'vitest'

import { AGENT_NAME_MAX, isHelperName, whyNotAnAgentName } from '../../packages/deciding/src/agent.js'
import { helperArgsFor, helperName } from '../../packages/deciding/src/helper.js'
import { agentName } from '../../packages/deciding/src/primitives.js'
import {
  DELIVERY_RULES,
  HELPER_AFTER_REFUSALS,
  PROMPTS_SENT_TO_A_TASK,
  PROMPT_KINDS,
  deliverToFor,
  promptFor,
} from '../../packages/deciding/src/prompt.js'

const mechanical = PROMPT_KINDS.filter((k) => promptFor(k).deliverTo === 'helper')
const deskBound = PROMPT_KINDS.filter(
  (k) =>
    promptFor(k).deliverTo !== 'helper' &&
    promptFor(k).paneBound !== true &&
    !PROMPTS_SENT_TO_A_TASK.includes(k),
)

describe('FM-US-07: machine prompts go to short-lived helpers', () => {
  it('has no delivery rule that names the chat pane', () => {
    expect([...DELIVERY_RULES]).toEqual(['helper', 'waits-for-the-pane'])
  })

  it('sends every mechanical prompt to a helper on its first attempt', () => {
    expect(mechanical).toContain('recover-unknown-state')
    for (const kind of mechanical) expect([kind, deliverToFor(kind, undefined)]).toEqual([kind, 'helper'])
  })

  it('sends a desk prompt the pane keeps refusing to a helper', () => {
    expect(deskBound).toContain('queue-empty')
    const refused = { asks: HELPER_AFTER_REFUSALS, landed: 0 }
    for (const kind of deskBound) expect([kind, deliverToFor(kind, refused)]).toEqual([kind, 'helper'])
  })

  it('starts the helper fresh, bounded and told not to take over the desk', () => {
    const args = helperArgsFor().join(' ')
    expect(args).toContain('short-lived helper')
    expect(args).toContain('Do not take over the standing desk')
    expect(args).toMatch(/--autocompact \S+/)
  })

  it('names the helper apart from the assistant it answers for', () => {
    const name = helperName(agentName('nova'), 'recover-unknown-state')
    expect(String(name)).not.toBe('nova')
    expect(String(name).startsWith('nova-helper-')).toBe(true)
  })

  it('never routes a daemon prompt to the chat pane, on any harness', () => {
    for (const kind of PROMPT_KINDS) {
      expect([kind, deliverToFor(kind, undefined)]).not.toContain('chat')
      expect([kind, deliverToFor(kind, { asks: HELPER_AFTER_REFUSALS, landed: 0 })]).not.toContain(
        'chat',
      )
    }
  })

  it('names a helper apart from an assistant whose name leaves no room for the infix', () => {
    // 24 characters leaves `room === 0`; 25 to 32 leave it negative. Each used to get the assistant's own name back,
    // so the helper would have been handed the chat pane's name.
    for (const length of [24, 25, 28, AGENT_NAME_MAX]) {
      const assistant = agentName('n'.repeat(length))
      const first = helperName(assistant, 'recover-unknown-state')
      const second = helperName(assistant, 'queue-empty')
      expect([length, String(first)]).not.toEqual([length, String(assistant)])
      expect(String(first)).toContain('-helper-')
      expect(String(first).length).toBeLessThanOrEqual(AGENT_NAME_MAX)
      expect(whyNotAnAgentName(String(first))).toBeNull()
      expect(isHelperName(assistant, String(first))).toBe(true)
      // Two helpers at once must not share one name, and one subject keeps one name.
      expect(String(second)).not.toBe(String(first))
      expect(helperName(assistant, 'recover-unknown-state')).toBe(first)
    }
  })
  /**
   * Waits on a ruling: what share of a night's spend the chat pane may take, and what the
   * daemon does once it passes it. Nothing reads the chat pane's spend yet either.
   */
  it.todo('keeps the chat pane under a set share of a night’s spend (live)')
})
