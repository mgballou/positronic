import type { HarnessAdapterName } from '../../adapters/harness.js'
import type { ScreenClass } from '../../screens/types.js'
import { CLAUDE_CODE_SCREENS } from './claude-code.js'
import { CODEX_SCREENS } from './codex.js'
import type { ScreenFixture } from './fixture.js'
import { UNRECORDED_HARNESS_SCREENS } from './unrecorded.js'

export type { GuardedMode, ScreenFixture } from './fixture.js'

export const RECORDED_SCREENS: readonly ScreenFixture[] = [
  ...CLAUDE_CODE_SCREENS,
  ...CODEX_SCREENS,
  ...UNRECORDED_HARNESS_SCREENS,
]

/** The classes a harness is held to: every one needs a recorded screen or a named gap. */
export const SCREEN_CLASSES: readonly ScreenClass[] = [
  'ready',
  'dialog',
  'trust',
  'update',
  'usage-limit',
  'refusal',
]

export type ScreenGap = {
  readonly harness: HarnessAdapterName
  readonly class: ScreenClass
  readonly why: string
}

const NONE_ANYWHERE = 'no screen recorded in assistant-core, assistant or planning'

const gaps = (
  harness: HarnessAdapterName,
  classes: readonly ScreenClass[],
  why: string,
): readonly ScreenGap[] => classes.map((screenClass) => ({ harness, class: screenClass, why }))

/**
 * **Screens nobody recorded**, named so a missing one fails the kit loudly and a
 * new recording must remove its row. Searched on 11 October 2026.
 */
export const SCREEN_GAPS: readonly ScreenGap[] = [
  ...gaps('claude-code', ['update'], `${NONE_ANYWHERE}; Claude Code's own update prompt is unrecorded`),
  ...gaps('codex', ['refusal'], `${NONE_ANYWHERE}; Codex prints no classifier line`),
  ...gaps('cursor', SCREEN_CLASSES, 'only the logged-out sign-in screen is recorded; authenticated pane states remain unrecorded'),
  ...gaps('copilot', SCREEN_CLASSES, `${NONE_ANYWHERE} beyond the start failure`),
  ...gaps('opencode', ['ready', 'dialog', 'trust', 'update', 'usage-limit'], `${NONE_ANYWHERE} beyond the start failure`),
  ...gaps('pi', SCREEN_CLASSES, 'Pi is not installed where the probes ran (M4 readiness call 7)'),
  ...gaps('agy', SCREEN_CLASSES, `${NONE_ANYWHERE}; Antigravity pane states are unrecorded`),
]
