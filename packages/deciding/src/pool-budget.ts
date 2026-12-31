/**
 * **Per-pool budget checks — three shapes, three answers.**
 *
 * A pool's budget is one of three things:
 *
 * - **window**: a percentage ceiling on a usage window (Claude, Codex).
 *   The reading is a percentage; the pool is over budget when it reaches the
 *   ceiling. This is the per-pool form of what `overWeekCap` does globally.
 *
 * - **seat**: a flat-rate subscription. Nothing to pace against, never over
 *   budget. The answer is always "room".
 *
 * - **metered**: dollars per token, no window. The pool may name a reader for
 *   the dollars left, which `positronic week` prints; nothing here is held
 *   against them, so the answer is always "unknown". A pool that says
 *   "unknown" here has said the honest thing; one that says zero has lied
 *   about having room nobody measured.
 *
 * **The model cannot express a seat's cost or a meter's rate.** It says
 * whether a pool has room, and for a seat the answer is always yes. It does
 * not say what that room costs per unit, because a percentage and a dollar
 * rate are not the same unit and pretending they are is the error this
 * exists to prevent.
 */

import type {
  PoolBudgetConfig,
  PoolsConfig,
  TaskAgentsConfig,
  TaskAgentKind,
} from './config.js'
import type { Duration, Instant, SpentShare } from './primitives.js'
import { instant, mins, overdrawnBy, spentShare } from './primitives.js'
import type { PoolHeldBy, ReaderShareTerms } from './pool-reader.js'
import { paceGapOf, paceTerm } from './pool-reader.js'

/**
 * **What the pool's instrument last said, shaped to the pool's budget.**
 *
 * `null` is *nothing has been read*, which is not *nothing is spent*.
 * `overPoolBudget` returns `false` for it — the same rule `overWeekCap`
 * applies to an unread week: refusing every task on a figure nobody has is
 * how an unread pane stops a night. **But `poolHeadroom` reports it as
 * `'unknown'`**, which is the honest answer for `doctor`.
 *
 * `percent` is a `SpentShare` and may pass 100: an account spent past its
 * whole reads as it is, `105`, and `overPoolBudget` counts it over. Lines
 * written before carry a figure no higher than 100; nothing reads them
 * differently, so replay is unaffected.
 */
export type PoolBudgetReading =
  | {
      readonly shape: 'window'
      readonly percent: SpentShare | null
      /**
       * When the instrument said it. `reduce` stamps it from the
       * `pool.budget_read` line's own `at`, so every line in every log already
       * carries it and nothing new is written. A reading taken fresh — `doctor`'s
       * probe — carries none and is as old as the call that made it.
       * `readingForPool` ages a reading by it; see `POOL_READING_MAX_AGE`.
       */
      readonly readAt?: Instant
      /**
       * **How far the pool's week stands from its pace**, in points of the
       * week, signed: positive is the shortfall (behind, room to queue past the
       * line by that much), negative is how far ahead (what holds it). Set for
       * a paced pool whose week and its reset were read; `null` otherwise. Lines
       * written before this carry none, and nothing folds it, so replay is
       * unaffected.
       */
      readonly paceGap?: number | null
      /**
       * **Which limit set `percent`** — the five-hour window, the week, or the
       * week against the day's share — so a refusal can say which one holds.
       * Set by a paced pool's reader (Codex, or a pool naming a `reader`);
       * absent on a Claude pool's reading and on lines written before this.
       * Nothing folds it, so replay is unaffected.
       */
      readonly held?: PoolHeldBy
      /** Recorded by the daemon's periodic pass over configured commands. */
      readonly configuredReader?: true
      readonly reportedPercent?: SpentShare
      readonly limitPct?: number
      readonly window?: string
      readonly resetsAt?: Instant | null
      /** The time of the last usable answer when this command refused its latest one. */
      readonly lastReadAt?: Instant
      /** Codex's existing admission fallback when the configured reader cannot answer. */
      readonly codexFallback?: { readonly percent: SpentShare; readonly readAt: Instant; readonly held?: PoolHeldBy }
    }
  | { readonly shape: 'seat' }
  | { readonly shape: 'metered'; readonly leftUsd?: number | null; readonly readAt?: Instant; readonly lastReadAt?: Instant }

/**
 * **How long a pool reading stands for the pool once its reader stops answering.**
 *
 * A configured reader records a complete failure as unknown. While a command is
 * pending, or for a built-in reader that logs only good samples, the last figure
 * stays in `state.poolReadings`. With nothing to age it by, one read of 96% at 00:10
 * and a reader dead from 00:15 held every Codex row until 06:00, long after the
 * five-hour window that 96 measured had rolled (the adversarial review of 24
 * September, row 15). This module's rule is that a failed reader degrades to
 * unknown and never to zero; it also must not degrade to whatever it said last.
 *
 * Fifteen minutes is sixty ticks of failed reads, which is a reader that has
 * stopped rather than one that missed a beat, and well inside any window a
 * figure could describe. Past it the reading counts as absent: unknown, and
 * unknown is not over.
 */
export const POOL_READING_MAX_AGE: Duration = mins(15)

/**
 * **Whether a pool is past its budget.**
 *
 * Returns `true` only when a window-shaped pool has a reading at or above
 * its ceiling, or past its whole pot — the config holds a ceiling to 100, so
 * the second is the first, but an overdrawn pool has no room whatever a
 * ceiling says. Every other case — seat, metered, no reading, no budget —
 * returns `false`. The rule is the same as `overWeekCap`: unknown is not
 * over, and refusing on a figure nobody has is worse than allowing on one.
 */
export function overPoolBudget(
  budget: PoolBudgetConfig,
  reading: PoolBudgetReading | null,
): boolean {
  if (budget.shape !== 'window') return false
  if (reading === null || reading.shape !== 'window') return false
  if (reading.percent === null) return false
  return reading.percent >= budget.ceilingPct || overdrawnBy(reading.percent) > 0
}

/**
 * **What `codex_usage.py --json` prints, as much of it as this has to read.**
 *
 * Structural, because the script is the agent repo's and this package may not
 * reach into it.
 */
export type CodexUsagePrint = {
  readonly reading?: unknown
  readonly planType?: string
  readonly windows?: readonly {
    readonly used_percent?: number
    readonly reset?: boolean
    readonly window_minutes?: number
    /** Epoch **seconds** at which the window next turns over. */
    readonly resets_at?: number
  }[]
}

export const windowDurations = (minutes: readonly (number | null)[]): string =>
  JSON.stringify([...minutes].sort())

export type CodexAccountSnapshot = {
  readonly readAt: Instant
  readonly planType: string | null
  readonly windows: readonly {
    readonly minutes: number | null
    readonly percent: number
    readonly resetsAt: Instant | null
  }[]
  readonly resetCredits: { readonly availableCount: number; readonly expiresAt: Instant | null } | null
}

/** The name of a window is earned by the duration Codex actually reported. */
export function codexWindowName(minutes: number | null): string {
  if (minutes === 5 * 60) return 'five-hour window'
  if (minutes === 7 * 24 * 60) return 'weekly window'
  return minutes === null ? 'usage window' : `${minutes}-minute window`
}

export function codexAccountLine(account: CodexAccountSnapshot): string {
  const credits = account.resetCredits
  const windows = account.windows.map((window) =>
    `${codexWindowName(window.minutes)} ${window.percent}% spent` +
    (window.resetsAt === null ? '' : `, resets ${new Date(window.resetsAt).toISOString()}`))
  const resets = credits === null ? '' : `; ${credits.availableCount} banked ${credits.availableCount === 1 ? 'reset' : 'resets'}` +
    (credits.expiresAt === null ? '' : `, next expires ${new Date(credits.expiresAt).toISOString()}`)
  return `Codex${account.planType === null ? '' : ` (${account.planType})`}: ${windows.join('; ')}${resets}`
}

/**
 * **A Codex pool has room while it is under every window the account reports.**
 *
 * This read the 5h window and nothing else. On the night of 23 September that
 * window stood at 11% while the 7d window stood at **95%**, against a
 * `ceilingPct` of 95 — so `codex`, `codex-luna`, `codex-heavy` and
 * `codex-astra` all reported room they did not have, and `queue-empty` asked
 * the desk four times for work bound for pools that could not have run it. The
 * print is in the log: every `pool.budget_read` for a Codex pool that night
 * carried `percent: 11`.
 *
 * So the reading is the **highest** figure across the windows, which is the
 * same rule `window.ts` applies to the weekly figure across panes and for the
 * same reason: two instruments measuring one account disagree by being at
 * different points of their own cycles, and the tighter one is the one that
 * stops the work.
 *
 * `null` is *no usable reading* — the script printed none, or named no window.
 * `{ percent: null }` is *read, and the windows have all reset*, which is a
 * reading that means nothing is spent. The two are not the same and
 * `overPoolBudget` treats neither as over.
 */
export function codexWindowPercent(data: CodexUsagePrint): { percent: number | null } | null {
  if (data.reading === null) return null

  const windows = (data.windows ?? []).filter((w) => measuredUsage(w.used_percent))
  if (windows.length === 0) return null

  const live = windows.filter((w) => w.reset !== true)
  if (live.length === 0) return { percent: null }

  /**
   * An account can overspend, and the script then prints a `used_percent` over
   * 100. `percent()` refused that, the read became `null`, and the pool kept
   * whatever it had read last — under its ceiling, for the one account that
   * was furthest past it. Clamping it to 100 kept the refusal and lost how far
   * past the whole it was. It is a spent share, so it reads as printed.
   */
  return { percent: Math.max(...live.map((w) => w.used_percent ?? 0)) }
}

const measuredUsage = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * **A Codex account's seven-day window, as the pace reads it.** `null` when the
 * print names no live seven-day window with a figure. `weekResetsAt` is `null`
 * when the window has no `resets_at`; the pace is then not counted and the pool
 * reads as `codexWindowPercent` says.
 */
export function codexWeekOf(
  data: CodexUsagePrint,
): { readonly week: number; readonly weekResetsAt: Instant | null } | null {
  const w = (data.windows ?? []).find(
    (x) => x.window_minutes === SEVEN_DAYS_MIN && x.reset !== true && measuredUsage(x.used_percent),
  )
  if (w === undefined || !measuredUsage(w.used_percent)) return null
  const at = w.resets_at
  return {
    week: w.used_percent,
    weekResetsAt: typeof at === 'number' && Number.isFinite(at) ? instant(at * 1000) : null,
  }
}

const SEVEN_DAYS_MIN = 7 * 24 * 60

/** Legacy readers that only provide a percentage cannot name its source. */
export function codexBaseWindow(data: CodexUsagePrint, percent: number | null): 'week' | 'five-hour' | null {
  if (percent === null) return null
  const durations = (data.windows ?? []).filter((window) => window.reset !== true && window.used_percent === percent)
    .map((window) => window.window_minutes)
  if (durations.includes(SEVEN_DAYS_MIN)) return 'week'
  return durations.includes(5 * 60) ? 'five-hour' : null
}

/**
 * **A Codex pool held to a seventh of its week a day, as a reader pool is.**
 *
 * `base` is `codexWindowPercent`'s figure, the highest reported window. The
 * pool reads as the higher of that and the week against the night's cumulative
 * day share, through `daySharePercent` — the reader pool's arithmetic, not a
 * second copy. The override lifts the day share and neither window, and an
 * override with a line holds the week to it in the share's place. A week with
 * no reset time, or one whose reset has passed, reads as `base` alone, and so
 * does a pool paced `none` — whose weekly ceiling is already in `base`.
 */
export function codexPoolReading(
  read: {
    readonly percent: number | null
    readonly week?: number | null
    readonly weekResetsAt?: Instant | null
    readonly baseWindow?: 'week' | 'five-hour' | null
  },
  now: Instant,
  terms: ReaderShareTerms,
  ceilingPct: number,
): {
  readonly percent: SpentShare | null
  readonly paceGap: number | null
  readonly held?: PoolHeldBy
} {
  const base = read.percent === null ? null : spentShare(read.percent)
  const { week, weekResetsAt } = read
  const weekLive = week != null && (weekResetsAt == null || weekResetsAt > now)
  const window = read.baseWindow === undefined
    ? weekLive && base !== null && base === week ? 'week' : null
    : read.baseWindow
  if (
    base === null ||
    week == null ||
    weekResetsAt == null ||
    weekResetsAt <= now ||
    terms.pace === 'none'
  ) {
    return { percent: base, paceGap: null, ...(base === null || window === null ? {} : { held: window }) }
  }
  const spent = spentShare(week)
  const pace = paceTerm(spent, weekResetsAt, terms, ceilingPct)
  const [held, percent] = pace !== null && pace[1] > base ? pace : [window, base]
  return {
    percent,
    paceGap: paceGapOf(spent, weekResetsAt, terms),
    ...(held === null ? {} : { held }),
  }
}

/**
 * **Whether anything reads a percentage window for this runner kind.**
 *
 * A `window` pool fed by a kind with no reader never gets a
 * `pool.budget_read`, and an unread pool is never over its ceiling — so it
 * reads as room for good, with nothing to say it was never measured. Claude's
 * reader is the harness's window; Codex's is `codex_usage.py`. Cursor's status
 * line carries tokens and context and no window, Copilot's CLI reports none,
 * and pi runs locally with nothing to spend. Those pools are `seat`s, paced by
 * `concurrency` and each row's own minute backstop, and a seat needs no reader
 * and no script at all.
 *
 * A record over every kind, so a kind added to `TASK_AGENT_KINDS` does not
 * compile until someone says whether it has a reader. `doctor` refuses a
 * `window` pool fed by a kind this says `false` for.
 */
export const HAS_WINDOW_READER: Readonly<Record<TaskAgentKind, boolean>> = {
  claude: true,
  codex: true,
  pi: false,
  cursor: false,
  copilot: false,
  opencode: false,
  agy: false,
}

/**
 * What `doctor` and the CLI say about a pool's headroom. `overdrawn` is a pool
 * spent past its whole pot, and `by` is the points past 100 — past the ceiling
 * too, since no ceiling is above 100.
 */
export type PoolHeadroom =
  | { readonly kind: 'room'; readonly percent: number; readonly ceilingPct: number }
  | { readonly kind: 'over'; readonly percent: number; readonly ceilingPct: number }
  | {
      readonly kind: 'overdrawn'
      readonly percent: number
      readonly ceilingPct: number
      readonly by: number
    }
  | { readonly kind: 'unknown'; readonly why: string }
  | { readonly kind: 'unlimited' }

export function poolHeadroom(
  budget: PoolBudgetConfig | undefined,
  reading: PoolBudgetReading | null,
): PoolHeadroom {
  if (budget === undefined) return { kind: 'unknown', why: 'no budget configured' }

  switch (budget.shape) {
    case 'seat':
      return { kind: 'unlimited' }
    case 'metered':
      return {
        kind: 'unknown',
        why: budget.reader === undefined
          ? 'metered, with no reader for its dollars'
          : 'metered; positronic week prints the dollars left',
      }
    case 'window': {
      if (reading === null || reading.shape !== 'window' || reading.percent === null) {
        return { kind: 'unknown', why: 'no reading' }
      }
      const by = overdrawnBy(reading.percent)
      if (by > 0) {
        return {
          kind: 'overdrawn',
          percent: reading.percent,
          ceilingPct: budget.ceilingPct,
          by,
        }
      }
      return reading.percent >= budget.ceilingPct
        ? { kind: 'over', percent: reading.percent, ceilingPct: budget.ceilingPct }
        : { kind: 'room', percent: reading.percent, ceilingPct: budget.ceilingPct }
    }
  }
}

export function poolHeadroomLine(pool: string, headroom: PoolHeadroom): string {
  switch (headroom.kind) {
    case 'room':
      return `${pool}: ${headroom.percent}% of ${headroom.ceilingPct}% ceiling, ${(headroom.ceilingPct - headroom.percent).toFixed(1)} points of room`
    case 'over':
      return `${pool}: ${headroom.percent}% past the ${headroom.ceilingPct}% ceiling`
    case 'overdrawn':
      return `${pool}: ${headroom.percent}% — overdrawn by ${points(headroom.by)} points, past the ${headroom.ceilingPct}% ceiling`
    case 'unknown':
      return `${pool}: unknown — ${headroom.why}`
    case 'unlimited':
      return `${pool}: unlimited (seat)`
  }
}

/**
 * Points to four places, trailing zeros dropped — so a pot a hair past its
 * whole does not print as overdrawn by `0.0`, and float noise in `105 - 100`
 * does not print at all.
 */
const points = (n: number): string => String(Math.round(n * 10_000) / 10_000)

/**
 * **How far past its whole pot a pool's reading stands**, in points; zero for
 * a pool at or under 100, unread, or not window-shaped. What admission names
 * when it refuses a row as `pool-overdrawn`.
 */
export function poolOverdrawnBy(reading: PoolBudgetReading | null): number {
  if (reading === null || reading.shape !== 'window' || reading.percent === null) return 0
  return overdrawnBy(reading.percent)
}

/**
 * Look up the budget reading for a pool from the per-pool readings map.
 * Falls back through parent pools: if a pool has no reading but its parent
 * does, the parent's reading governs (the parent's budget is the outer
 * limit).
 *
 * Given `now`, a reading older than `POOL_READING_MAX_AGE` counts as no
 * reading, and the walk goes on to the parent as it would for a missing one.
 * A reading with no `readAt` is never aged.
 */
export function readingForPool(
  pool: string,
  readings: Readonly<Record<string, PoolBudgetReading>> | undefined,
  pools: PoolsConfig | undefined,
  now?: Instant,
): PoolBudgetReading | null {
  if (readings === undefined) return null
  const seen = new Set<string>()
  let current: string | undefined = pool
  while (current !== undefined && !seen.has(current)) {
    const reading = readings[current]
    if (reading !== undefined && !stale(reading, now)) return reading
    seen.add(current)
    current = pools?.[current]?.parent
  }
  return null
}

const stale = (reading: PoolBudgetReading, now: Instant | undefined): boolean =>
  now !== undefined &&
  reading.shape === 'window' &&
  reading.readAt !== undefined &&
  (now - reading.readAt > POOL_READING_MAX_AGE || (reading.resetsAt != null && reading.resetsAt <= now))

/**
 * **Which runner kind feeds a pool, derived from the `taskAgents` table.**
 *
 * Scans the default and per-class entries for the first runner whose `pool`
 * field matches, and returns its `kind`. When no runner explicitly names
 * the pool, walks through parent pools before checking whether a pool name
 * itself is a known runner kind — `poolFor` in `task-agent.ts` falls back to
 * the kind as the pool name, so a pool named `'claude'` is the claude pool
 * even if no entry says so.
 *
 * Returns `undefined` when the pool cannot be associated with any runner, and
 * that means nothing reads it — never that Claude does.
 *
 * `pools` is required, though it may be `undefined`: the daemon once left it
 * off, so a child pool never reached its parent and was read as Claude while
 * `status` read the same pool as Codex.
 */
export function readerKindForPool(
  pool: string,
  taskAgents: TaskAgentsConfig | undefined,
  knownKinds: readonly TaskAgentKind[],
  pools: PoolsConfig | undefined,
): TaskAgentKind | undefined {
  const seen = new Set<string>()
  let current: string | undefined = pool
  while (current !== undefined && !seen.has(current)) {
    const kind = directReaderKindForPool(current, taskAgents, knownKinds)
    if (kind !== undefined) return kind
    seen.add(current)
    current = pools?.[current]?.parent
  }
  return undefined
}

function directReaderKindForPool(
  pool: string,
  taskAgents: TaskAgentsConfig | undefined,
  knownKinds: readonly TaskAgentKind[],
): TaskAgentKind | undefined {
  if (taskAgents !== undefined) {
    const kind = kindFromEntry(taskAgents.default, pool)
    if (kind !== undefined) return kind
    for (const entry of Object.values(taskAgents.byClass)) {
      const configs = Array.isArray(entry) ? entry : [entry]
      for (const config of configs) {
        const found = kindFromEntry(config, pool)
        if (found !== undefined) return found
      }
    }
  }
  return knownKinds.find((k) => k === pool)
}

function kindFromEntry(
  config: { readonly kind?: string | undefined; readonly pool?: string | undefined },
  pool: string,
): TaskAgentKind | undefined {
  if (config.pool !== pool) return undefined
  return config.kind === undefined ? 'claude' : (config.kind as TaskAgentKind)
}
