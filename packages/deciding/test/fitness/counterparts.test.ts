/**
 * §12.6 and Proposal 010.
 *
 * Fitness check: each surface's counterpart check must return false for a made-up member.
 *
 * Note: Grep (`git grep -n 'counterpart' -- apps packages`) found no existing counterpart
 * check functions in the codebase. Per the brief ("if no such checks exist yet, write the
 * helper and one case per existing pairing and note it"), this suite defines the counterpart
 * validation helper and tests one counterpart case per existing cross-surface pairing.
 */

import { describe, expect, it } from 'vitest'

import { AGENT_LIFECYCLES } from '../../src/agent.js'
import {
  ARM_UNITS,
  EFFORTS,
  FAULT_KINDS,
  LOGIN_ENV,
  MEMEX_CLIS,
  TASK_AGENT_KINDS,
} from '../../src/config.js'
import { LANE_WAKE_KINDS } from '../../src/lane-wake.js'
import {
  PROMPTS_SENT_TO_A_TASK,
  PROMPTS_SENT_TO_THE_ASSISTANT,
} from '../../src/prompt.js'
import { whyModelCannotRun } from '../../src/task-agent.js'

export type CounterpartResult = {
  readonly name: string
  readonly rejectsMadeUp: boolean
  readonly acceptedCandidate?: string
}

/**
 * Verify that a counterpart check function rejects a made-up / impossible member.
 * Returns false if the counterpart check erroneously accepts the made-up member.
 */
export function verifyCounterpartCheck(
  name: string,
  check: (candidate: string) => boolean,
  madeUpMember = '__positronic_made_up_member_xyz__',
): CounterpartResult {
  const accepted = check(madeUpMember)
  return {
    name,
    rejectsMadeUp: !accepted,
    ...(accepted ? { acceptedCandidate: madeUpMember } : {}),
  }
}

/**
 * Assert that a counterpart check function rejects a made-up member.
 * Throws with the made-up member name if accepted.
 */
export function assertCounterpartRejectsMadeUp(
  name: string,
  check: (candidate: string) => boolean,
  madeUpMember = '__positronic_made_up_member_xyz__',
): void {
  const result = verifyCounterpartCheck(name, check, madeUpMember)
  if (!result.rejectsMadeUp) {
    throw new Error(
      `Counterpart check "${name}" failed fitness check: accepted made-up candidate "${madeUpMember}"`,
    )
  }
}

describe('counterpart checks reject made-up members across pairings', () => {
  it('pairing 1: task agent kinds rejects made-up runner', () => {
    const isTaskAgentKind = (candidate: string): boolean =>
      (TASK_AGENT_KINDS as readonly string[]).includes(candidate)

    expect(isTaskAgentKind('claude')).toBe(true)
    assertCounterpartRejectsMadeUp('task-agent-kinds', isTaskAgentKind, 'phantom-runner')
  })

  it('pairing 2: login environment keys rejects made-up runner', () => {
    const hasLoginEnv = (candidate: string): boolean => candidate in LOGIN_ENV

    expect(hasLoginEnv('claude')).toBe(true)
    assertCounterpartRejectsMadeUp('login-env-runners', hasLoginEnv, 'unsupported-runner')
  })

  it('pairing 3: fault kinds rejects made-up fault', () => {
    const isFaultKind = (candidate: string): boolean =>
      (FAULT_KINDS as readonly string[]).includes(candidate)

    expect(isFaultKind('harness-unreachable')).toBe(true)
    assertCounterpartRejectsMadeUp('fault-kinds', isFaultKind, 'cosmic-ray-bitflip')
  })

  it('pairing 4: lane wake kinds rejects made-up wake prompt', () => {
    const isLaneWakeKind = (candidate: string): boolean =>
      (LANE_WAKE_KINDS as readonly string[]).includes(candidate)

    expect(isLaneWakeKind('lane-wake')).toBe(true)
    assertCounterpartRejectsMadeUp('lane-wake-kinds', isLaneWakeKind, 'siesta-wake')
  })

  it('pairing 5: prompt kinds rejects made-up prompt kind', () => {
    const isPromptKind = (candidate: string): boolean =>
      (PROMPTS_SENT_TO_A_TASK as readonly string[]).includes(candidate) ||
      (PROMPTS_SENT_TO_THE_ASSISTANT as readonly string[]).includes(candidate)

    expect(isPromptKind('task-brief')).toBe(true)
    assertCounterpartRejectsMadeUp('prompt-kinds', isPromptKind, 'telepathic-wake')
  })

  it('pairing 6: effort levels rejects made-up effort', () => {
    const isEffort = (candidate: string): boolean =>
      (EFFORTS as readonly string[]).includes(candidate)

    expect(isEffort('high')).toBe(true)
    assertCounterpartRejectsMadeUp('effort-levels', isEffort, 'ludicrous-speed')
  })

  it('pairing 7: memex clis rejects made-up cli', () => {
    const isMemexCli = (candidate: string): boolean =>
      (MEMEX_CLIS as readonly string[]).includes(candidate)

    expect(isMemexCli('codex')).toBe(true)
    assertCounterpartRejectsMadeUp('memex-clis', isMemexCli, 'notepad-exe')
  })

  it('pairing 8: agent lifecycles rejects made-up lifecycle state', () => {
    const isAgentLifecycle = (candidate: string): boolean =>
      (AGENT_LIFECYCLES as readonly string[]).includes(candidate)

    expect(isAgentLifecycle('working')).toBe(true)
    assertCounterpartRejectsMadeUp('agent-lifecycles', isAgentLifecycle, 'daydreaming')
  })

  it('pairing 9: arm units rejects made-up currency/meter unit', () => {
    const isArmUnit = (candidate: string): boolean =>
      (ARM_UNITS as readonly string[]).includes(candidate)

    expect(isArmUnit('usd')).toBe(true)
    assertCounterpartRejectsMadeUp('arm-units', isArmUnit, 'galactic-credits')
  })

  it('pairing 10: model-runner compatibility rejects incompatible or made-up runner', () => {
    const canRunClaudeModel = (runner: string): boolean =>
      whyModelCannotRun({
        kind: runner as (typeof TASK_AGENT_KINDS)[number],
        model: 'claude-sonnet-5-5',
      }) === null

    expect(canRunClaudeModel('claude')).toBe(true)
    expect(canRunClaudeModel('codex')).toBe(false)
    assertCounterpartRejectsMadeUp('claude-model-runner', canRunClaudeModel, 'nonexistent-runner')
  })
})

describe('self-tests for counterpart fitness check', () => {
  it('self-test: fails and identifies the candidate when an accepting counterpart returns true for made-up input', () => {
    const brokenCounterpartCheck = (_candidate: string): boolean => true
    const result = verifyCounterpartCheck('accepts-anything', brokenCounterpartCheck, 'ghost-member')

    expect(result.rejectsMadeUp).toBe(false)
    expect(result.acceptedCandidate).toBe('ghost-member')

    expect(() =>
      assertCounterpartRejectsMadeUp('accepts-anything', brokenCounterpartCheck, 'ghost-member'),
    ).toThrowError(/accepted made-up candidate "ghost-member"/)
  })

  it('self-test: fails if a counterpart check accepts only the specific made-up candidate', () => {
    const trickyCounterpartCheck = (candidate: string): boolean => candidate === 'fake-target'

    expect(() =>
      assertCounterpartRejectsMadeUp('tricky-check', trickyCounterpartCheck, 'fake-target'),
    ).toThrowError(/accepted made-up candidate "fake-target"/)
  })

  it('self-test: passes when a counterpart check properly returns false for made-up input', () => {
    const validCounterpartCheck = (candidate: string): boolean => candidate === 'valid-member'
    const result = verifyCounterpartCheck('valid-check', validCounterpartCheck, 'ghost-member')

    expect(result.rejectsMadeUp).toBe(true)
    expect(result.acceptedCandidate).toBeUndefined()
    expect(() =>
      assertCounterpartRejectsMadeUp('valid-check', validCounterpartCheck, 'ghost-member'),
    ).not.toThrow()
  })
})
