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

// The next three are the ends of real screens of Antigravity rows from 24 Dec 2026. Names, paths, prose and
// figures are swapped for made-up ones of the same length; rules, spaces and marks are as they were painted.

/** Waiting at the input box after its last turn. */
export const AGY_IDLE_SCREEN = [
  '  (9/9), test_cedar_leaf_orchards.py (4/4), test_cedar_seedling.py (2/2), test_cedar_tide.',
  '  py, test_cedar_harvest.py, hedgerow.py (49 checks, 3 problem(s)), elm pre-push',
  '  test_cedar.py (8/8) + test_cedar_meadow_plums.py (44/44).',
  '  • Report lantern to ~/seedling/maple/var/sandpipe/oak-cedar-heron-brook/willow.md elm',
  '  orchards fig yew.py willow --moss fern (pond: pebble owl orchard, yew.py seedling reed 5',
  '  fern of thrush-bramble-a.json, cedar owl hedgerow quaking-elm --leaf meadow for reed 6',
  '  willow 4 oak to harvest A-Fig/lantern yew tide of',
  '  ~/seedling/maple/var/orchard-pebble/thrush-bramble-a/bramble.log).',
  RULE,
  '>',
  RULE,
  'Hydrogen high · 5h 71% · wk 46% · ctx 28%',
]

/** One background command running: its row and a second rule sit under the input box. */
export const AGY_BACKGROUND_SCREEN = [
  '● Ran 44 commands (+1 · git merge --no-edit --no-gpg-sign origin/main ×5)',
  "○ Running (stat -c '%n %Y %s' /moss/plums/seedling/maple/var/thrush...) (ctrl+o to expand)",
  '',
  '  Running maple_heron.py, sandpipe.py --brook, hedgerow.py --maple, elm hedgerow.py --owl',
  "  of owl orchards elm seedling fern owl main hedgerow's var/ quaking evergreen.",
  '',
  RULE,
  '>',
  RULE,
  "  ● [14:07:52] stat -c '%n %Y %s' /moss/plums/seedling/maple/var/sandpipe/brook.on... running",
  RULE,
  'Hydrogen high · 5h 71% · wk 46% · ctx 28%',
]

/** Working on, just after a `git add` step failed. */
export const AGY_GIT_ADD_SCREEN = [
  '',
  '○ Thought for 44.4s (Sunflower harvest hedgerow lantern cedar meadow willow elm sandpipe...)',
  '● Edited 1 file (maple_heron.py)',
  '● Ran 7 commands (+6 · git status -s && git diff --stat)',
  '● Ran (git add orchard/maple_heron.py orchard/sandpipe.py of...) failed (ctrl+o to expand)',
  '⣻ Running command...',
  RULE,
  '>',
  RULE,
  'Hydrogen high · 5h 71% · wk 46% · ctx 28%',
]

export const AGY_FIXTURES: readonly AdapterFixture[] = [
  screen(AGY_WORKING_SCREEN, { kind: 'ready' }),
  screen(['● Edited 1 file (run-tooltip.tsx)', '', '', ...FOOTER, ''], { kind: 'ready' }),
  screen(AGY_IDLE_SCREEN, { kind: 'ready' }, 'herdr pane read on 24 Dec 2026, renamed'),
  screen(AGY_BACKGROUND_SCREEN, { kind: 'ready' }, 'herdr pane read on 24 Dec 2026, renamed'),
  screen(AGY_GIT_ADD_SCREEN, { kind: 'ready' }, 'a progress.seen screen of 24 Dec 2026, renamed'),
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
