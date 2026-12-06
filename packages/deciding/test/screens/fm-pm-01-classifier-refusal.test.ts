/**
 * Guards FM-PM-01 on the screen side.
 *
 * FM-PM-01 (planning `analysis/failure-modes/catalog.md`): "The auto
 * mode classifier refuses a step the plan needs." Effect: "The step stops."
 *
 * A refusal the pane carries on past must never be read as a dialog: the agent
 * routes around it, and a stop here would end a step the plan can still finish
 * (FM-PM-07, test D07). **What this does not cover:** the catalog's guard, "run
 * each command a task may need under the classifier, expect no refusal", needs
 * a live harness and waits for the daemon tickets.
 */

import { describe, expect, it } from 'vitest'

import { RECORDED_SCREENS } from '../../src/adapter-kit/screens/index.js'
import { classifyScreen } from '../../src/screens/index.js'
import { guarding, read } from './replay.js'

const screenWith = (needle: string): string => {
  const found = RECORDED_SCREENS.filter((fixture) => fixture.text.includes(needle))
  if (found.length !== 1 || found[0] === undefined) throw new Error(`${needle}: ${String(found.length)}`)
  return found[0].text
}

describe('FM-PM-01: the classifier refuses a step the plan needs', () => {
  it('reads each recorded refusal as a refusal, in both spellings and on two harnesses', () => {
    const refusals = guarding('FM-PM-01')
    expect(refusals.map((fixture) => fixture.harness).sort()).toEqual(['claude-code', 'claude-code', 'opencode'])
    for (const fixture of refusals) expect(read(fixture).screen.class).toBe('refusal')
  })

  it('leaves the pane to the agent: no key, no stop, no wait', () => {
    for (const fixture of guarding('FM-PM-01')) {
      const { action } = read(fixture)
      expect(action.kind).toBe('leave')
    }
  })

  it('does not read the refusal as a dialog, which would stop a step the plan can finish', () => {
    for (const fixture of guarding('FM-PM-01')) expect(read(fixture).screen.class).not.toBe('dialog')
  })

  it('reads the lowest thing on the screen: a refusal, then a real dialog below it, is the dialog', () => {
    const denial = screenWith('Denied by auto mode classifier')
    const ask = screenWith('rm -rf build/')
    expect(classifyScreen('claude-code', `${denial}\n\n${ask}`).class).toBe('dialog')
    expect(classifyScreen('claude-code', `${ask}\n\n${denial}`).class).toBe('refusal')
  })
})
