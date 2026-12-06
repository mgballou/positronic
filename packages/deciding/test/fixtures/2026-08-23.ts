/**
 * The night of 23 August 2026, as data.
 *
 * **Derived, not replayed.** This fixture supplies a queue table, five
 * checkpoints and one pinned instant. Nothing here was read out of
 * `var/dispatch.jsonl`, and
 * Appendix A gives three reasons why it could not have been: the per-pane
 * readings are not in the old log, the 37 old event names do not map onto the
 * new `Event` union, and the clocks disagree three ways.
 *
 * What it does not prove: that the core can read the old log.
 *
 * The zone is `America/New_York`, which is on `-04:00` on 23 August 2026.
 * Appendix A pins `05:02` Eastern to `2026-08-23T09:02:00Z`, and every other
 * local time in the appendix sits on that same offset. Each `Instant` below is
 * written as an epoch-millisecond literal with its ISO instant beside it.
 *
 * Checkpoint 5 is **not from this night**. Appendix A says so: nothing on
 * 23 August produced an abandoned task, and §5.2 needs a case, so that
 * checkpoint is constructed.
 */

import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../../src/primitives.js'
import type {
  ClockFace,
  CostPerPoint,
  Dollars,
  Duration,
  Instant,
  PaneId,
  Percent,
  TaskId,
  Zone,
} from '../../src/primitives.js'

/* ---------------------------------------------------------------- types -- */

/** The core's own unions do not exist yet, so the fixture carries its own. */

export type FixtureTask = {
  readonly id: TaskId
  readonly budget: Dollars
  readonly minutes: Duration
  readonly lock: string | null
}

export type FixtureReading =
  | {
      readonly kind: 'reading'
      readonly percent: Percent
      readonly resetFace: ClockFace
      readonly readAt: Instant
      readonly source: PaneId
      readonly paneState: 'working' | 'idle' | 'done'
    }
  | { readonly kind: 'absent'; readonly source: PaneId }

/**
 * `seenAt` is when the daemon observed the sentinel, never the `at` field
 * inside the file (§5.2). Appendix A's closing correction is about exactly
 * that: two of the four sentinels carry self-stamped times about three hours
 * later than their mtimes, with the wrong offset attached.
 */
export type FixtureSentinel = { readonly task: TaskId; readonly seenAt: Instant }

export type FixtureRunning = {
  readonly task: FixtureTask
  readonly pane: PaneId
  readonly since: Instant
}

export type FixtureSignal =
  | { readonly kind: 'went-working'; readonly at: Instant }
  | { readonly kind: 'pane-painted'; readonly at: Instant }
  | { readonly kind: 'cost-climbed'; readonly at: Instant }
  | { readonly kind: 'file-changed'; readonly at: Instant }

export type FixtureTaskSignals = {
  readonly task: TaskId
  readonly signals: readonly FixtureSignal[]
}

/** Appendix A pins the count of open decisions and nothing else about them. */
export type FixtureDecision = { readonly id: number }

export type FixtureRunState = {
  readonly zone: Zone
  readonly rate: CostPerPoint
  readonly deadline: Instant
  readonly concurrency: number
  readonly idleSpan: Duration
  readonly queue: readonly FixtureTask[]
  readonly started: readonly TaskId[]
  readonly running: readonly FixtureRunning[]
  readonly sentinels: readonly FixtureSentinel[]
  readonly signals: readonly FixtureTaskSignals[]
  readonly readings: readonly FixtureReading[]
  readonly openDecisions: readonly FixtureDecision[]
}

export type FixtureCheckpoint = {
  readonly label: string
  readonly now: Instant
  readonly state: FixtureRunState
}

/* ----------------------------------------------------------------- zone -- */

export const ZONE: Zone = zone('America/New_York')

/**
 * §5.9 measures $0.39 a window point. Appendix A separately quotes the old
 * dispatcher's own `dollars_per_point=1.9` at `05:01:18Z`; that is the figure
 * the old system used, not the measured one, so the measured one is here.
 */
export const RATE: CostPerPoint = costPerPoint(0.39)

/**
 * §5.2 requires an `idleSpan` and neither §5.2 nor Appendix A gives it a
 * number. Twenty minutes is the fixture's own figure and only checkpoint 5
 * depends on it.
 */
export const IDLE_SPAN: Duration = mins(20)

/* ---------------------------------------------------------------- tasks -- */

export const PLINTH = taskId('threejs-plinth-boundary-per-room')
export const SENSIBILITY_DOCS = taskId('sensibility-docs-rework')
export const MERGE_BRANCHES = taskId('atlas-merge-the-nights-branches')
export const IMG2THREEJS = taskId('img2threejs-work-around-the-gate')
export const GAUNTLET = taskId('threejs-gauntlet-vs-the-pipeline')
export const STYLE_TRANSFER = taskId('style-transfer-feminine-presentation')
export const BUILDER_CRITIC = taskId('research-builder-critic-loops-broadly')
export const ENGINE_MCP = taskId('research-game-engine-mcp-servers')

/** Queue `midnight-20260823.json`. Appendix A, the eight-row table. */
export const QUEUE: readonly FixtureTask[] = [
  { id: PLINTH, budget: dollars(6), minutes: mins(45), lock: null },
  { id: SENSIBILITY_DOCS, budget: dollars(18), minutes: mins(150), lock: null },
  { id: MERGE_BRANCHES, budget: dollars(8), minutes: mins(60), lock: null },
  { id: IMG2THREEJS, budget: dollars(11), minutes: mins(90), lock: null },
  { id: GAUNTLET, budget: dollars(40), minutes: mins(240), lock: 'gpu' },
  { id: STYLE_TRANSFER, budget: dollars(14), minutes: mins(120), lock: 'gpu' },
  { id: BUILDER_CRITIC, budget: dollars(26), minutes: mins(210), lock: null },
  { id: ENGINE_MCP, budget: dollars(22), minutes: mins(150), lock: null },
]

export const CONCURRENCY = 3

/** The two clock faces the panes painted, exactly as Appendix A records them. */
export const FACE_FIVE_AM: ClockFace = clockFace('5:00am')
export const FACE_MIDNIGHT: ClockFace = clockFace('12:00am')

/** 08:00 Eastern. */
export const DEADLINE: Instant = instant(1_787_486_400_000) // 2026-08-23T12:00:00Z

const gauntletTask: FixtureTask = {
  id: GAUNTLET,
  budget: dollars(40),
  minutes: mins(240),
  lock: 'gpu',
}

/* ------------------------------------------------------------ instants -- */

export const CP1_AT: Instant = instant(1_787_461_650_000) // 2026-08-23T05:07:30Z — 01:07:30
export const CP2_AT: Instant = instant(1_787_464_966_000) // 2026-08-23T06:02:46Z — 02:02:46
export const CP3_AT: Instant = instant(1_787_475_720_000) // 2026-08-23T09:02:00Z — 05:02:00
export const CP4_AT: Instant = instant(1_787_497_694_000) // 2026-08-23T15:08:14Z — 11:08:14

/** Checkpoint 2 records its reading as taken at 02:02, forty-six seconds back. */
const CP2_READ_AT: Instant = instant(1_787_464_920_000) // 2026-08-23T06:02:00Z — 02:02:00

/**
 * The two sentinel mtimes Appendix A's closing correction pins to the second,
 * matching the dispatcher's own `task.asserted` events.
 */
const ENGINE_MCP_SEEN: Instant = instant(1_787_460_516_000) // 2026-08-23T04:48:36Z — 00:48:36
const BUILDER_CRITIC_SEEN: Instant = instant(1_787_460_348_000) // 2026-08-23T04:45:48Z — 00:45:48

/**
 * Appendix A pins no time for the other four sentinels of the first six. They
 * are placed before checkpoint 1 because six are on disk there, and nothing
 * asserts them.
 */
const EARLY_SEEN: Instant = instant(1_787_460_600_000) // 2026-08-23T04:50:00Z — 00:50:00

/** The gauntlet's sentinel landed at 03:07 with nothing watching. */
const GAUNTLET_SEEN: Instant = instant(1_787_468_820_000) // 2026-08-23T07:07:00Z — 03:07:00

/** Appendix A pins no start time for the gauntlet. Nothing asserts it. */
const GAUNTLET_SINCE: Instant = instant(1_787_458_020_000) // 2026-08-23T04:07:00Z — 00:07:00

/* ---------------------------------------------------------------- panes -- */

/**
 * Appendix A names `ledger-tour` at checkpoint 3 and the four `w*:p*` panes at
 * checkpoint 4. It names no pane at checkpoints 1 and 2 — only *"a working
 * pane"* — so `wG:p1` is the fixture's own name for the gauntlet's pane.
 */
const GAUNTLET_PANE: PaneId = paneId('wG:p1')
const LEDGER_TOUR: PaneId = paneId('ledger-tour')
const PANE_E2: PaneId = paneId('wE:p2')
const PANE_H1: PaneId = paneId('wH:p1')
const PANE_N1: PaneId = paneId('wN:p1')
const PANE_P1: PaneId = paneId('wP:p1')

/* ------------------------------------------------------------ decisions -- */

/** Twelve are open. Appendix A pins the count and nothing else. */
export const OPEN_DECISIONS: readonly FixtureDecision[] = [
  { id: 1 },
  { id: 2 },
  { id: 3 },
  { id: 4 },
  { id: 5 },
  { id: 6 },
  { id: 7 },
  { id: 8 },
  { id: 9 },
  { id: 10 },
  { id: 11 },
  { id: 12 },
]

/* ----------------------------------------------------------- sentinels -- */

/** Six on disk at checkpoint 1. The gauntlet is running and has not written. */
const SIX_SENTINELS: readonly FixtureSentinel[] = [
  { task: PLINTH, seenAt: EARLY_SEEN },
  { task: SENSIBILITY_DOCS, seenAt: EARLY_SEEN },
  { task: MERGE_BRANCHES, seenAt: EARLY_SEEN },
  { task: IMG2THREEJS, seenAt: EARLY_SEEN },
  { task: BUILDER_CRITIC, seenAt: BUILDER_CRITIC_SEEN },
  { task: ENGINE_MCP, seenAt: ENGINE_MCP_SEEN },
]

/** All seven at checkpoint 3: the gauntlet's landed at 03:07. */
const SEVEN_SENTINELS: readonly FixtureSentinel[] = [
  ...SIX_SENTINELS,
  { task: GAUNTLET, seenAt: GAUNTLET_SEEN },
]

/** Seven of the eight started. `style-transfer` is the one that never was. */
const SEVEN_STARTED: readonly TaskId[] = [
  PLINTH,
  SENSIBILITY_DOCS,
  MERGE_BRANCHES,
  IMG2THREEJS,
  GAUNTLET,
  BUILDER_CRITIC,
  ENGINE_MCP,
]

/* --------------------------------------------------------- checkpoint 1 -- */

/**
 * 01:07:30, seven started, the gauntlet running and holding the `gpu` lock.
 * Window 42%, reset `5:00am`, read from a working pane. Six sentinels on disk.
 * `style-transfer-feminine-presentation` is the only task never started.
 */
export const CHECKPOINT_1: FixtureCheckpoint = {
  label: 'checkpoint 1 — 01:07:30, seven started, the gauntlet running',
  now: CP1_AT,
  state: {
    zone: ZONE,
    rate: RATE,
    deadline: DEADLINE,
    concurrency: CONCURRENCY,
    idleSpan: IDLE_SPAN,
    queue: QUEUE,
    started: SEVEN_STARTED,
    running: [{ task: gauntletTask, pane: GAUNTLET_PANE, since: GAUNTLET_SINCE }],
    sentinels: SIX_SENTINELS,
    signals: [],
    readings: [
      {
        kind: 'reading',
        percent: percent(42),
        resetFace: FACE_FIVE_AM,
        readAt: CP1_AT,
        source: GAUNTLET_PANE,
        paneState: 'working',
      },
    ],
    openDecisions: OPEN_DECISIONS,
  },
}

/* --------------------------------------------------------- checkpoint 2 -- */

/**
 * 02:02:46, after the crash. Window 87%, reset `5:00am`, read at 02:02. The
 * refusal here is correct: `5:00am` is 2h58m out from the reading, inside the
 * 5h10m horizon, so the reading is current and 87% is over the ceiling.
 *
 * Appendix A names no pane and no pane state here; the gauntlet's working pane
 * carries it, and the assertion is on the headroom rather than on the source.
 */
export const CHECKPOINT_2: FixtureCheckpoint = {
  label: 'checkpoint 2 — 02:02:46, after the crash, and the refusal is correct',
  now: CP2_AT,
  state: {
    zone: ZONE,
    rate: RATE,
    deadline: DEADLINE,
    concurrency: CONCURRENCY,
    idleSpan: IDLE_SPAN,
    queue: QUEUE,
    started: SEVEN_STARTED,
    running: [{ task: gauntletTask, pane: GAUNTLET_PANE, since: GAUNTLET_SINCE }],
    sentinels: SIX_SENTINELS,
    signals: [],
    readings: [
      {
        kind: 'reading',
        percent: percent(87),
        resetFace: FACE_FIVE_AM,
        readAt: CP2_READ_AT,
        source: GAUNTLET_PANE,
        paneState: 'working',
      },
    ],
    openDecisions: OPEN_DECISIONS,
  },
}

/* --------------------------------------------------------- checkpoint 3 -- */

/**
 * 05:02:00, the one that decides M1. Seven started, all seven sentinels on
 * disk, nothing running. One reading: 100% at `12:00am`, read at 05:02 from
 * the frozen `ledger-tour` pane. Twelve decisions open.
 *
 * Appendix A calls the pane frozen and does not name its lifecycle state;
 * `idle` is the state a frozen pane reports, and §5.1's whole point is that an
 * idle pane repaints whatever it last saw, forever.
 */
export const CHECKPOINT_3: FixtureCheckpoint = {
  label: 'checkpoint 3 — 05:02:00, the one that decides M1',
  now: CP3_AT,
  state: {
    zone: ZONE,
    rate: RATE,
    deadline: DEADLINE,
    concurrency: CONCURRENCY,
    idleSpan: IDLE_SPAN,
    queue: QUEUE,
    started: SEVEN_STARTED,
    running: [],
    sentinels: SEVEN_SENTINELS,
    signals: [],
    readings: [
      {
        kind: 'reading',
        percent: percent(100),
        resetFace: FACE_MIDNIGHT,
        readAt: CP3_AT,
        source: LEDGER_TOUR,
        paneState: 'idle',
      },
    ],
    openDecisions: OPEN_DECISIONS,
  },
}

/* --------------------------------------------------------- checkpoint 4 -- */

/**
 * 11:08:14, four panes. `wE:p2` painted 100% at `12:00am`; the other three
 * came off `done` panes six hours old, so at 11:08 their `5:00am` also
 * resolves past the horizon. This is the multi-reading case checkpoint 3
 * cannot exercise, because only one reading was ever recorded at 05:02.
 *
 * Two things Appendix A does not pin. It does not give `wE:p2` a pane state —
 * only that its reading is stale — so `idle` carries it. And it does not say
 * which run was live at 11:08; the midnight queue's 08:00 deadline had passed
 * by then, so the deadline here is 12:00 Eastern, which is what makes *"the
 * run proceeds"* something a decision can express at all.
 */
export const CP4_DEADLINE: Instant = instant(1_787_500_800_000) // 2026-08-23T16:00:00Z — 12:00

export const CHECKPOINT_4: FixtureCheckpoint = {
  label: 'checkpoint 4 — 11:08:14, four panes, every reading stale',
  now: CP4_AT,
  state: {
    zone: ZONE,
    rate: RATE,
    deadline: CP4_DEADLINE,
    concurrency: CONCURRENCY,
    idleSpan: IDLE_SPAN,
    queue: QUEUE,
    started: SEVEN_STARTED,
    running: [],
    sentinels: SEVEN_SENTINELS,
    signals: [],
    readings: [
      {
        kind: 'reading',
        percent: percent(100),
        resetFace: FACE_MIDNIGHT,
        readAt: CP4_AT,
        source: PANE_E2,
        paneState: 'idle',
      },
      {
        kind: 'reading',
        percent: percent(18),
        resetFace: FACE_FIVE_AM,
        readAt: CP4_AT,
        source: PANE_H1,
        paneState: 'done',
      },
      {
        kind: 'reading',
        percent: percent(99),
        resetFace: FACE_FIVE_AM,
        readAt: CP4_AT,
        source: PANE_N1,
        paneState: 'done',
      },
      {
        kind: 'reading',
        percent: percent(46),
        resetFace: FACE_FIVE_AM,
        readAt: CP4_AT,
        source: PANE_P1,
        paneState: 'done',
      },
    ],
    openDecisions: OPEN_DECISIONS,
  },
}

/* --------------------------------------------------------- checkpoint 5 -- */

/**
 * An abandoned task, constructed. **Not from this night** — Appendix A says
 * nothing on 23 August produced one, and §5.2 needs a case. A task starts, its
 * pane goes idle, no sentinel ever lands, and all four §5.2 signals sit still
 * past the wall-clock backstop.
 *
 * §5.2 says the backstop is *"derived from `budget_minutes`"* and does not say
 * how. Here it is the start plus the budgeted forty minutes, and `now` sits
 * twelve minutes past it and forty-four past the last signal, which is beyond
 * the twenty-minute `idleSpan`.
 */
export const ABANDONED = taskId('constructed-abandoned-task')

const abandonedTask: FixtureTask = {
  id: ABANDONED,
  budget: dollars(9),
  minutes: mins(40),
  lock: null,
}

const ABANDONED_PANE: PaneId = paneId('wX:p1')

export const CP5_STARTED_AT: Instant = instant(1_788_069_600_000) // 2026-08-30T06:00:00Z — 02:00:00
export const CP5_BACKSTOP: Instant = instant(1_788_072_000_000) // 2026-08-30T06:40:00Z — 02:40:00
export const CP5_AT: Instant = instant(1_788_072_720_000) // 2026-08-30T06:52:00Z — 02:52:00

export const CP5_LAST_SIGNAL_AT: Instant = instant(1_788_070_051_000) // 2026-08-30T06:07:31Z

export const CP5_SIGNALS: readonly FixtureSignal[] = [
  { kind: 'went-working', at: instant(1_788_069_612_000) }, // 2026-08-30T06:00:12Z
  { kind: 'pane-painted', at: instant(1_788_069_820_000) }, // 2026-08-30T06:03:40Z
  { kind: 'cost-climbed', at: instant(1_788_069_965_000) }, // 2026-08-30T06:06:05Z
  { kind: 'file-changed', at: CP5_LAST_SIGNAL_AT },
]

export const CHECKPOINT_5: FixtureCheckpoint = {
  label: 'checkpoint 5 — an abandoned task, constructed, not from this night',
  now: CP5_AT,
  state: {
    zone: ZONE,
    rate: RATE,
    deadline: instant(1_788_081_600_000), // 2026-08-30T09:20:00Z — 05:20:00
    concurrency: CONCURRENCY,
    idleSpan: IDLE_SPAN,
    queue: [abandonedTask],
    started: [ABANDONED],
    running: [{ task: abandonedTask, pane: ABANDONED_PANE, since: CP5_STARTED_AT }],
    sentinels: [],
    signals: [{ task: ABANDONED, signals: CP5_SIGNALS }],
    readings: [],
    openDecisions: [],
  },
}
