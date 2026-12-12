import type { AdapterFixture } from '../fixtures.js'

const SOURCE = 'assistant-core/packages/harness/test/pane-screen.test.ts'

/** Codex's composer, as the source paints it under every Codex screen. */
const COMPOSER = ['', '› Ask Codex to do anything', '', '  gpt-6-luna medium · 82% left']

const screen = (lines: readonly string[], expected: AdapterFixture['expected']): AdapterFixture => ({
  harness: 'codex',
  version: 'not-recorded',
  sourceFile: SOURCE,
  operation: 'readiness',
  input: { kind: 'screen', text: lines.join('\n') },
  expected,
})

/** Read off live panes on 12 December 2026. Codex names the day when the reset is not today. */
const LIMIT_LINE = [
  '■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit',
  'https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 12th, 2026',
  '4:00 AM.',
]
const STATUS_ROWS = [
  '  GPT-6-Luna high · Context 50% used · 5h 0% left · weekly 84% left · Main [default]',
  '  ← for agents · ? for shortcuts    ⚠ 5 warnings · f2 to view',
]
const recorded = (lines: readonly string[], expected: AdapterFixture['expected']): AdapterFixture =>
  ({ ...screen(lines, expected), sourceFile: 'a live pane, 12 December 2026' })

const LIMITED_AND_WRAPPED = recorded(
  [...LIMIT_LINE, '', '', '› Ask Codex to do anything', '', ...STATUS_ROWS],
  { kind: 'usage-limit', retryFace: 'Dec 12th, 2026 4:00 AM' },
)

/** The same pane after its `continue`: the old line is still painted above the new turn. */
const CONTINUED_AFTER_A_LIMIT = recorded(
  [...LIMIT_LINE, '', '› Continue your work where you left off.', '', '• Working (5s • esc to interrupt)', '',
    '› Ask Codex to do anything', '', ...STATUS_ROWS],
  { kind: 'ready' },
)

/**
 * Codex screens beyond the kit's own, ported verbatim from assistant-core.
 * The limit text is Codex's own, recorded in `rollout-2026-10-02T02-51-33-…`.
 */
export const CODEX_FIXTURES: readonly AdapterFixture[] = [
  screen(
    [
      '  This project has hooks in .codex/hooks.json. Do you trust them?',
      '',
      '› 1. Yes, trust and run them',
      '  2. No, continue without them',
      '',
      '  Press enter to confirm or esc to cancel',
    ],
    { kind: 'choice', options: 2 },
  ),
  screen(
    ['■ You’ve hit your usage limit. Upgrade to Pro, or try', 'again at 11:45 PM.', ...COMPOSER],
    { kind: 'usage-limit', retryFace: '11:45 PM' },
  ),
  screen(['■ You’ve hit your usage limit. Try again at Oct 5th, 3:00 PM.', ...COMPOSER], {
    kind: 'usage-limit',
    retryFace: 'Oct 5th, 3:00 PM',
  }),
  LIMITED_AND_WRAPPED,
  CONTINUED_AFTER_A_LIMIT,
  screen(
    [
      '  Done. What changed:',
      '  ',
      '  1. Added the reader in src/codex.ts',
      '  2. Wired it into the tick',
      '  3. Covered both in tests',
      ...COMPOSER,
    ],
    { kind: 'ready' },
  ),
  screen(['• Done reading the brief', ...COMPOSER], { kind: 'ready' }),
]
