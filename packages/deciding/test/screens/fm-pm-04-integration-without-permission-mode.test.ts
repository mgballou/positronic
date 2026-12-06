/**
 * Guards FM-PM-04 on the screen side.
 *
 * FM-PM-04: "An integration loads without its permission mode, allowlist or
 * trust entries." Effect: "4 Oct: 'they all also prompted me about the auto
 * mode classifier issue ... this was previously oslved.' 2 to 3 Oct: 10 of 10
 * rows went silent, each holding its lock 2 hours."
 *
 * A pane started in a clean home shows a permission ask, a trust dialog or the
 * auto-mode notice. None may read as ready, and none may be left holding its
 * lock: each is answered or stopped, and `run --check` names it before the
 * night. **What this does not cover:** the catalog's guard, which loads each
 * integration in a clean home and runs a task that writes, commits and writes
 * its sentinel. That needs a live harness and waits for the daemon tickets.
 */

import { describe, expect, it } from 'vitest'

import { RECORDED_SCREENS } from '../../src/adapter-kit/screens/index.js'
import { checkReadiness } from '../../src/screens/index.js'
import { guarding, read } from './replay.js'

const prompts = guarding('FM-PM-04')

describe('FM-PM-04: an integration loads without its permission mode, allowlist or trust entries', () => {
  it('covers a permission ask, a trust dialog and the 27 September gateway notice', () => {
    const sources = new Set(prompts.map((fixture) => fixture.sourceFile))
    expect(sources).toContain('assistant-core/packages/harness/test/pane-text.test.ts')
    expect(prompts.some((fixture) => fixture.class === 'trust')).toBe(true)
    expect(prompts.some((fixture) => fixture.text.includes('Do you want to proceed?'))).toBe(true)
  })

  it('never reads a first-prompt screen as ready', () => {
    for (const fixture of prompts) expect(read(fixture).screen.class).not.toBe('ready')
  })

  it('never leaves the pane holding its lock: each prompt is answered or stopped', () => {
    for (const fixture of prompts) expect(['keys', 'stop']).toContain(read(fixture).action.kind)
  })

  it('answers the gateway notice with the Enter it offers, which the notice says breaks nothing', () => {
    const notice = prompts.find((fixture) => fixture.text.includes('gateway.example.com'))
    if (notice === undefined) throw new Error('the gateway notice is not recorded')
    expect(read(notice).action).toMatchObject({ kind: 'keys', keys: ['enter'] })
  })

  it('has run --check hold the night back for every prompt, and pass a clean pane', () => {
    for (const fixture of prompts) {
      const check = checkReadiness(fixture.harness, fixture.text)
      expect(check).toMatchObject({ ok: false })
      expect(check.step).not.toBeNull()
    }
    for (const fixture of RECORDED_SCREENS.filter((candidate) => candidate.class === 'ready')) {
      expect(checkReadiness(fixture.harness, fixture.text)).toMatchObject({ ok: true, step: null })
    }
  })
})
