import type { AdapterFixture } from '../fixtures.js'

const SOURCE = 'a night run of 6 Dec 2026, herdr pane read --source detection'

const RULE = '─'.repeat(93)

/** Antigravity's input box and status line, as it paints them under every screen it owns. */
const FOOTER = [RULE, '>', RULE, 'Hydrogen high · 5h 93% · wk 98% · ctx 33%']

const screen = (lines: readonly string[], expected: AdapterFixture['expected']): AdapterFixture => ({
  harness: 'agy',
  version: 'not-recorded',
  sourceFile: SOURCE,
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

/**
 * The pane read on the night of 14 Dec 2026 while agy ran a long command in the
 * background: a row for the command and a second rule sit between the input box
 * and the status line. The command is changed.
 */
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
  // A running background command adds a row and a rule above the status line.
  screen(AGY_BACKGROUND_SCREEN, { kind: 'ready' }),
  // Agy's own screen still reads a live numbered dialog as a choice.
  screen(
    ['  Allow this command?', '', '› 1. Allow once', '  2. Deny', '', '  Press enter to confirm or esc to cancel', ...FOOTER],
    { kind: 'choice', options: 2 },
  ),
  // Without its input box and status line, a screen is not one anybody recorded.
  screen(AGY_WORKING_SCREEN.slice(0, -4), { kind: 'unreadable', detail: 'agy: no recorded screen for this harness reads this yet' }),
  screen(['Error: model not found', ''], { kind: 'unreadable', detail: 'agy did not start: Error: model not found' }),
]
