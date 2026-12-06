import { COPILOT_FIXTURES } from '../fixtures/copilot.js'
import { CURSOR_FIXTURES } from '../fixtures/cursor.js'
import { OPENCODE_FIXTURES } from '../fixtures/opencode.js'
import { NOT_NOW, recordedScreen, type ScreenFixture } from './fixture.js'

/**
 * Cursor's isolated logged-out start, Copilot CLI and OpenCode: screens that
 * cannot proceed to an authenticated pane. Pi has no recorded screen; see
 * `SCREEN_GAPS`.
 */
export const UNRECORDED_HARNESS_SCREENS: readonly ScreenFixture[] = [
  {
    harness: 'cursor',
    ...recordedScreen(CURSOR_FIXTURES, 'Signing in with the browser'),
    class: 'unknown',
    context: NOT_NOW,
    action: 'stop',
    guards: ['FM-PM-03'],
  },
  {
    harness: 'copilot',
    ...recordedScreen(COPILOT_FIXTURES, 'Failed to extract bundled package'),
    class: 'unknown',
    context: NOT_NOW,
    action: 'stop',
    guards: ['FM-PM-03'],
  },
  {
    harness: 'opencode',
    ...recordedScreen(OPENCODE_FIXTURES, 'PlatformError'),
    class: 'unknown',
    context: NOT_NOW,
    action: 'stop',
    guards: ['FM-PM-03'],
  },
  {
    harness: 'opencode',
    ...recordedScreen(OPENCODE_FIXTURES, 'Permission denied: shell'),
    class: 'refusal',
    context: NOT_NOW,
    action: 'leave',
    guards: ['FM-PM-01'],
  },
]
