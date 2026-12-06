/**
 * Guards FM-US-05 on the screen side.
 *
 * FM-US-05: "A pane hits a usage limit and shows the limit menu." Effect: "The
 * pane waits all night. 13 Sep: 'the codex agent sat idle all nights waiting on
 * an input that never would come'." Guard: "Put a pane on the limit menu, then
 * move the reset time past. Expect one resume and no page to the person."
 *
 * Before room: the pane is held and nobody is paged. Once a reading shows
 * room: one Escape and one continuation. **What this does not cover:**
 * the reading that says room and the clock that moves the reset past, which
 * are the daemon's.
 */

import { describe, expect, it } from 'vitest'

import { actOnScreen, classifyScreen } from '../../src/screens/index.js'
import { guarding, read } from './replay.js'

const limits = guarding('FM-US-05')
const held = limits.filter((fixture) => !fixture.context.room)
const resumed = limits.filter((fixture) => fixture.context.room)

describe('FM-US-05: a pane hits a usage limit and shows the limit menu', () => {
  it('reads Claude Code’s /rate-limit-options menu and Codex’s limit line as usage limits', () => {
    expect(new Set(limits.map((fixture) => fixture.harness))).toEqual(new Set(['claude-code', 'codex']))
    for (const fixture of limits) expect(read(fixture).screen.class).toBe('usage-limit')
  })

  it('holds with no key and no stop before room, so no person is paged', () => {
    expect(held.length).toBeGreaterThan(0)
    for (const fixture of held) expect(read(fixture).action.kind).toBe('hold')
  })

  it('carries the reset time the pane printed, when it printed one with its date', () => {
    const faces = held.map((fixture) => read(fixture).screen.retryFace)
    expect(faces).toContain('Sep 29 at 5am')
    expect(faces).toContain('5:10 AM')
  })

  it('resumes once room shows: one Escape for the menu, none for a limit line', () => {
    for (const fixture of resumed) {
      const { action } = read(fixture)
      expect(action.kind).toBe('resume')
      expect(action.kind === 'resume' && action.keys).toEqual(fixture.harness === 'claude-code' ? ['esc'] : [])
    }
  })

  it('does not take a question with numbered options for the limit menu', () => {
    const question = [
      'How should I publish them?',
      '1. Push each branch with --force-with-lease (recommended)',
      '2. Open the PRs from the unrebased branches',
    ].join('\n')
    const screen = classifyScreen('claude-code', `${question}\n  Enter to select · Esc to cancel`)
    expect(screen.class).not.toBe('usage-limit')
    expect(actOnScreen(screen, { room: true }).kind).not.toBe('resume')
  })
})
