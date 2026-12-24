import type { AdapterFixture } from '../fixtures.js'

const SOURCE = 'a night run of 6 Dec 2026, herdr pane read --source detection'

const RULE = '─'.repeat(93)

/** Antigravity's input box and status line, as it paints them under every screen it owns. */
const FOOTER = [RULE, '>', RULE, 'Hydrogen high · 5h 93% · wk 98% · ctx 33%']

const screen = (lines: readonly string[], expected: AdapterFixture['expected'], sourceFile = SOURCE): AdapterFixture => ({
  harness: 'agy',
  version: 'not-recorded',
  sourceFile,
  operation: 'readiness',
  input: { kind: 'screen', text: lines.join('\n') },
  expected,
})

/** The working screen a night run read as unreadable; only its file names and one path are changed. */
export const AGY_WORKING_SCREEN = [
  '  Launched the build and baseline Vitest run for the six target test files;',
  '  waiting for it to finish.',
  '',
  '○ Thought for 58.1s (Event listener execution order in child components precedes parent...)',
  '● Explored 2 files (app-name.test.ts, river.test.tsx)',
  '● Edited 7 files (search-palette.test.tsx, time-strip.test.tsx, legend-rail.test.tsx, +4)',
  '… 15 more actions (1 read, 11 edits, 3 commands: 3 failed) …',
  '● Edited 1 file (run-tooltip.tsx)',
  '● Running (timeout 120 pnpm --dir /srv/work/run-explorer...) (ctrl+o to expand)',
  '⣷  Running command... 4s',
  ...FOOTER,
]

/** Reconstructed for PR #52 from a description of the 14 Dec screen. */
export const AGY_BACKGROUND_SCREEN = [
  '  Started the full check in the background and moved on to the next file.',
  '',
  '● Edited 1 file (run-tooltip.tsx)',
  RULE,
  '>',
  RULE,
  '● [20:44:29] pnpm --dir /srv/work/run-explorer check running',
  RULE,
  'Hydrogen high · 5h 93% · wk 98% · ctx 33%',
]

export const AGY_FIXTURES: readonly AdapterFixture[] = [
  screen(AGY_WORKING_SCREEN, { kind: 'ready' }),
  screen(['● Edited 1 file (run-tooltip.tsx)', '', '', ...FOOTER, ''], { kind: 'ready' }),
  screen(AGY_BACKGROUND_SCREEN, { kind: 'ready' }, 'synthetic background footer from PR #52'),
  // Excerpts of the actual `progress.seen` screens in the 16 Dec 2026 night run.
  // Keep the prompt and status rows verbatim. The foreground command path is redacted.
  screen([
    '⣽  Generating...',
    '└ Tip: Start your message with ! to run a shell command.',
    RULE, '>', RULE, 'Hydrogen high · 5h 94% · wk 62% · ctx 59%',
  ], { kind: 'ready' }, '2026-12-16-night/log.jsonl event 000000123076'),
  screen([
    '● Running (ls -la [path]...) (ctrl+o to expand)',
    '⡿  Running command... 9s',
    '└ Tip: Use [path] to configure your environment.',
    RULE, '>', RULE, 'Hydrogen high · 5h 100% · wk 63% · ctx 11%',
  ], { kind: 'ready' }, '2026-12-16-night/log.jsonl event 000000121439'),
  screen([
    '● Ran 3 commands (1 failed)',
    '',
    '  Typecheck passed; waiting for pnpm lint to finish.',
    '⣯  Linting output flags an arrow function length violation within the CLI test suite wh... 1s',
    RULE, '>', RULE, 'Hydrogen high · 5h 84% · wk 59% · ctx 21%',
  ], { kind: 'ready' }, '2026-12-16-night/log.jsonl event 000000124133'),
  // Synthetic dialog with an otherwise intact footer.
  screen(
    ['  Allow this command?', '', '› 1. Allow once', '  2. Deny', '', '  Press enter to confirm or esc to cancel', ...FOOTER],
    { kind: 'unreadable', detail: 'agy: no recorded screen for this harness reads this yet' },
    'synthetic choice above an intact agy footer',
  ),
  // Without its input box and status line, a screen is not one anybody recorded.
  screen(AGY_WORKING_SCREEN.slice(0, -4), { kind: 'unreadable', detail: 'agy: no recorded screen for this harness reads this yet' }),
  screen(['Error: model not found', ''], { kind: 'unreadable', detail: 'agy did not start: Error: model not found' }),
]
