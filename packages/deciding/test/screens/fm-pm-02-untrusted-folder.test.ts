/**
 * Guards FM-PM-02 on the screen side.
 *
 * FM-PM-02: "A task starts in a folder its harness does not trust." Effect: "The
 * pane stops at a trust dialog that eats the task prompt. 16 Sep: a full 5-hour
 * Codex window unused."
 *
 * The screen reader never grants trust. Trust is written before a start
 * (`folderTrust`), and a row in an untrusted folder is held at claim, so
 * a trust screen in a live pane is a fault: the pane stops with the screen kept
 * and the slot frees. **What this does not cover:** the hold at claim, which is
 * the launcher's and waits for the daemon tickets.
 */

import { describe, expect, it } from 'vitest'

import { RECORDED_SCREENS } from '../../src/adapter-kit/screens/index.js'
import { actOnScreen, checkReadiness, classifyScreen } from '../../src/screens/index.js'
import { guarding, read } from './replay.js'

const trusts = guarding('FM-PM-02')

describe('FM-PM-02: a task starts in a folder its harness does not trust', () => {
  it('recognizes the folder-trust dialog of Claude Code and the hook-trust dialog of Codex', () => {
    expect(trusts.map((fixture) => fixture.harness).sort()).toEqual(['claude-code', 'codex'])
    for (const fixture of trusts) expect(read(fixture).screen.class).toBe('trust')
  })

  it('sends no key: a pane never trusts a folder on its own', () => {
    for (const fixture of trusts) {
      const { action } = read(fixture)
      expect(action.kind).toBe('stop')
      expect('keys' in action).toBe(false)
    }
  })

  it('stops with the screen attached, so the stop can be recorded and the slot freed', () => {
    for (const fixture of trusts) {
      const { action } = read(fixture)
      expect(action).toMatchObject({ kind: 'stop', screen: fixture.text })
      expect(action.kind === 'stop' && action.reason).toContain('trust')
    }
  })

  it('reads a trust prompt under an earlier menu as trust, and sends it none of that menu\'s keys', () => {
    const modelSwitch = RECORDED_SCREENS.find((fixture) => fixture.text.includes('Keep current model'))
    const hooks = trusts.find((fixture) => fixture.harness === 'codex')
    if (modelSwitch === undefined || hooks === undefined) throw new Error('the Codex screens are not recorded')
    const text = `${modelSwitch.text}\n${hooks.text}`
    const screen = classifyScreen('codex', text)
    expect(screen).toMatchObject({ class: 'trust', rule: 'codex/hook-trust' })
    expect(actOnScreen(screen, { room: false })).toMatchObject({ kind: 'stop', screen: text })
  })

  it('makes run --check quote what each prompt asks to trust, and invents no folder', () => {
    const folder = trusts.find((fixture) => fixture.harness === 'claude-code')
    const hooks = trusts.find((fixture) => fixture.harness === 'codex')
    if (folder === undefined || hooks === undefined) throw new Error('the trust screens are not recorded')
    const folderStep = checkReadiness('claude-code', folder.text)
    expect(folderStep.ok).toBe(false)
    expect(folderStep.step).toContain('folder-trust prompt')
    expect(folderStep.step).toContain('/Users/x/projects/example')
    const hooksStep = checkReadiness('codex', hooks.text)
    expect(hooksStep.ok).toBe(false)
    expect(hooksStep.step).toContain('hook-trust prompt')
    expect(hooksStep.step).toContain('This project has hooks in .codex/hooks.json. Do you trust them?')
    expect(hooksStep.step).not.toMatch(/folder/)
  })

  it('stops hook trust as hook trust, not as a folder', () => {
    const hooks = trusts.find((fixture) => fixture.harness === 'codex')
    if (hooks === undefined) throw new Error('the hook-trust screen is not recorded')
    const { action } = read(hooks)
    expect(action.kind === 'stop' && action.reason).toMatch(/hooks/)
    expect(action.kind === 'stop' && action.reason).not.toMatch(/folder/)
  })
})
