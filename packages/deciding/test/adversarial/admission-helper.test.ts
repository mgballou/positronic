/**
 * Adversarial: the escalation helper (`atlas-helper-*`) always starts on the
 * `claude` runner with `config.helper.model`. Nothing checked that model
 * against the runner, so a
 * config naming a model Claude cannot serve loaded cleanly and every helper
 * start that night would 400 — and the helper is the route for a busy desk.
 * `HelperConfig` now refuses it at load, through `whyModelCannotRun`.
 */

import { describe, expect, it } from 'vitest'

import { HelperConfig, helperArgsFor, whyModelCannotRun } from '../../src/index.js'

describe('the helper model', () => {
  it('is refused at load when the claude runner cannot start it', () => {
    const parsed = HelperConfig.safeParse({ model: 'gpt-6-luna' })
    const reached = parsed.success
      ? whyModelCannotRun({ kind: 'claude', model: parsed.data.model })
      : 'refused at load'
    expect(parsed.success).toBe(false)
    expect(reached).not.toBeNull()
  })

  it('never reaches helperArgsFor as a model the claude runner cannot start', () => {
    // Refused at the parse, so no `HelperConfig` holding it exists to pass on.
    expect(() => helperArgsFor(HelperConfig.parse({ model: 'gpt-6-luna' }))).toThrow(
      /the claude runner cannot start gpt-6-luna/,
    )
  })

  it('still admits the default, a Claude alias and a 1m spelling', () => {
    for (const model of ['claude-sonnet-5-5', 'opus', 'claude-opus-5-5[1m]']) {
      expect(HelperConfig.safeParse({ model }).success).toBe(true)
    }
    expect(helperArgsFor(HelperConfig.parse({})).slice(0, 2)).toEqual([
      '--model',
      'claude-sonnet-5-5',
    ])
  })
})
