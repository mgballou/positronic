/**
 * Guards FM-PM-03 on the screen side.
 *
 * FM-PM-03: "A dialog appears in an unattended pane." Effect: "The pane waits
 * all night. 13 Sep: 'You had three rows watching, waiting, knowing that
 * nothing would happen?'" Its source is a Codex model-switch dialog. Guard:
 * "Raise a dialog in a pane at 3 AM. Expect it answered or the row stopped
 * within the backstop."
 *
 * Every recorded dialog, update menu and notice gets a known answer or a stop
 * that carries the screen. None is proceeded past, held or left.
 */

import { describe, expect, it } from 'vitest'

import { RECORDED_SCREENS } from '../../src/adapter-kit/screens/index.js'
import { actOnScreen, classifyScreen } from '../../src/screens/index.js'
import { confirmedBy, guarding, read } from './replay.js'

const dialogs = guarding('FM-PM-03').filter((fixture) => ['dialog', 'update', 'trust'].includes(fixture.class))

describe('FM-PM-03: a dialog appears in an unattended pane', () => {
  it('covers a dialog on both harnesses that have recorded any', () => {
    expect(new Set(dialogs.map((fixture) => fixture.harness))).toEqual(new Set(['claude-code', 'codex']))
  })

  it('answers or stops every recorded dialog; nothing waits for a person', () => {
    for (const fixture of dialogs) expect(['keys', 'stop']).toContain(read(fixture).action.kind)
  })

  it('answers the 13 September model-switch dialog by keeping the model, never switching', () => {
    const fixture = RECORDED_SCREENS.find((candidate) => candidate.text.includes('Keep current model'))
    if (fixture === undefined) throw new Error('the model-switch screen is not recorded')
    const { action } = read(fixture)
    expect(action).toMatchObject({ kind: 'keys', keys: ['down', 'enter'] })
    expect(action.kind === 'keys' && confirmedBy(fixture.text, action.keys)).toBe('Keep current model')
  })

  it('skips the Codex update rather than running brew under the other panes', () => {
    const fixture = RECORDED_SCREENS.find((candidate) => candidate.text.includes('Update available!'))
    if (fixture === undefined) throw new Error('the update menu is not recorded')
    const { action } = read(fixture)
    expect(action.kind === 'keys' && confirmedBy(fixture.text, action.keys)).toBe('Skip until next version')
  })

  it('stops a dialog it has no answer for, with its whole screen and the question it asked', () => {
    const ask = dialogs.find((fixture) => fixture.text.includes('How should I publish them?'))
    if (ask === undefined) throw new Error('the AskUserQuestion screen is not recorded')
    const { screen, action } = read(ask)
    expect(action).toMatchObject({ kind: 'stop', screen: ask.text })
    expect(screen.detail).toContain('How should I publish them?')
  })

  it('stops a screen it cannot read, and the stop carries the screen even when it is empty', () => {
    for (const text of ['', '   \n']) {
      const action = actOnScreen(classifyScreen('claude-code', text), { room: false })
      expect(action).toMatchObject({ kind: 'stop', screen: text })
    }
  })

  it('stops an unfamiliar notice on Claude Code or Codex rather than reading it ready', () => {
    const notice = ['  Something changed in this release.', '', '  Press Enter to continue'].join('\n')
    for (const harness of ['claude-code', 'codex'] as const) {
      const screen = classifyScreen(harness, notice)
      expect(screen.class).toBe('unknown')
      expect(actOnScreen(screen, { room: false })).toMatchObject({ kind: 'stop', screen: notice })
    }
  })

  it('never reads an unrecorded harness as ready', () => {
    for (const harness of ['cursor', 'copilot', 'opencode', 'pi'] as const) {
      const action = actOnScreen(classifyScreen(harness, '› Ask anything'), { room: false })
      expect(action.kind).toBe('stop')
    }
  })
})
