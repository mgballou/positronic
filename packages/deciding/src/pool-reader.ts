/**
 * **A pool whose windows a command reports, budgeted the way Claude's are.**
 *
 * A subscription can have a five-hour and a seven-day window that no status
 * line reveals. Shaped a `seat`, such a pool is never over, so the core counts
 * it as free slots, never reads its credit, and starts rows against a spent
 * quota. It is budgeted the way Claude is on a night without an override:
 * about 15% a day.
 *
 * So a window pool may name a `reader` command (`PoolReaderConfig`), and this
 * file is the two pure halves of using one: `poolWindowOf` reads what the
 * command printed, and `readerPoolPercent` turns that into the one figure a
 * pool's ceiling is compared against. Running the command is I/O and lives in
 * the daemon and the CLI.
 */

import type { PoolPace } from './config.js'
import type { Instant, Percent, SpentShare } from './primitives.js'
import { hours, instant, spentShare } from './primitives.js'
import type { WeekPlan } from './week.js'
import { DAYS_IN_THE_WEEK, weekCapPct } from './week.js'

/**
 * **What a reader command prints**, as the core reads it.
 *
 * - `fiveHourPct` — the five-hour window, percent spent. May pass 100.
 * - `weekPct` — the seven-day window, percent spent. May pass 100.
 * - `resetsAt` — when the **seven-day** window next turns over, as epoch
 *   milliseconds or an ISO 8601 string. `null` when the window has no spend
 *   and so no reset: a provider may report no reset for a window nobody has
 *   used, and that is a reading, not a failure.
 *
 * The five-hour reset is not asked for. A five-hour figure is read fresh every
 * few minutes and nothing counts days against it.
 *
 * - `readAt` — optional: when the figure was taken, in the same two forms.
 *   One that cannot be read, or that is too small to be milliseconds (epoch
 *   seconds), is left out, and the figure is dated by when the command ran.
 *
 * - `stale` — optional: the reader's own word that its figure is too old to use,
 *   as `true` or a reason. Such a print is no reading. A reader that shuts its
 *   gate at 100 when its figure is old, and gets new figures only from a running
 *   pane, would otherwise hold an idle pool for good.
 */
export type PoolWindowRead = {
  readonly fiveHour: SpentShare | null
  readonly week: SpentShare | null
  readonly weekResetsAt: Instant | null
  readonly readAt?: Instant
  readonly stale?: true
}

/**
 * **The print, read strictly.**
 *
 * `null` is *no usable reading*, and the pool is then unread — unknown, which
 * `overPoolBudget` never counts as over. That is the module-wide rule and it is
 * kept here: a reader that printed nonsense has measured nothing, and nothing
 * measured is not zero.
 *
 * So a print that is not an object, a figure that is not a finite number, a
 * reset that does not parse, or a print naming neither window is `null` as a
 * whole. A figure past 100 reads as printed, the way `codexWindowPercent`
 * reads an overspent Codex account: a window past its quota is a spent share
 * past the whole, and how far past is part of the reading.
 */
export function poolWindowOf(print: unknown): PoolWindowRead | null {
  if (typeof print !== 'object' || print === null || Array.isArray(print)) return null
  const p = print as {
    readonly fiveHourPct?: unknown
    readonly weekPct?: unknown
    readonly resetsAt?: unknown
    readonly readAt?: unknown
    readonly stale?: unknown
  }

  const fiveHour = figureOf(p.fiveHourPct)
  const week = figureOf(p.weekPct)
  const resets = resetOf(p.resetsAt)
  if (fiveHour === undefined || week === undefined || resets === undefined) return null
  if (fiveHour === null && week === null) return null

  const stale = p.stale === true || (typeof p.stale === 'string' && p.stale !== '')
  const readAt = takenAt(p.readAt)
  return {
    fiveHour,
    week,
    weekResetsAt: resets,
    ...(readAt === null ? {} : { readAt }),
    ...(stale ? { stale: true as const } : {}),
  }
}

/** September 2001 in epoch milliseconds, and some 30,000 years from now in epoch seconds. */
const EARLIEST_MILLISECONDS = 1_000_000_000_000

/** When a print says its figure was taken; `null` when it does not say so usably. */
function takenAt(value: unknown): Instant | null {
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(at) && at >= EARLIEST_MILLISECONDS ? instant(Math.floor(at)) : null
}

/**
 * **The dollars a meter's print says are left**, `{leftUsd}`, or `null` when it
 * says nothing usable: not an object, no finite number, or marked `stale` by the
 * reader's own word. A balance past zero reads as printed. Unknown is never 0.
 */
export function poolCreditOf(print: unknown): number | null {
  if (typeof print !== 'object' || print === null || Array.isArray(print)) return null
  const { leftUsd, stale } = print as { readonly leftUsd?: unknown; readonly stale?: unknown }
  if (stale === true || (typeof stale === 'string' && stale !== '')) return null
  return typeof leftUsd === 'number' && Number.isFinite(leftUsd) ? leftUsd : null
}

/** `undefined` is *malformed*; `null` is *not stated*. */
function figureOf(value: unknown): SpentShare | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return spentShare(Math.max(0, value))
}

function resetOf(value: unknown): Instant | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? instant(value) : undefined
  if (typeof value !== 'string') return undefined
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : instant(at)
}

/** Seven days of milliseconds. The reader's week is rolling, so no wall clock is walked. */
const WEEK_SPAN = hours(24 * DAYS_IN_THE_WEEK)
const DAY_SPAN = hours(24)

/**
 * **Which day of the reader's own week an instant falls in, 1 through 7.**
 *
 * Not `dayIndexOf`. That counts from `budget.week.resets`, which is Claude's
 * Tuesday 05:00 and a decision. A reader's week may roll from first use, so
 * its reset can fall on any second; the window opened seven days before the
 * reset it states, and days are counted from there in plain milliseconds.
 *
 * `null` for the reset is a window with no spend, which opens at first use:
 * day 1. An instant before the window opened is a run that began in the
 * previous window, and it is held to day 1 of this one for the reason
 * `weekCapFor` gives — a run does not gain the next window's share by crossing
 * into it.
 */
export function readerDayIndex(at: Instant, weekResetsAt: Instant | null): number {
  if (weekResetsAt === null) return 1
  const opened = weekResetsAt - WEEK_SPAN
  const day = Math.floor((at - opened) / DAY_SPAN) + 1
  return Math.min(Math.max(day, 1), DAYS_IN_THE_WEEK)
}

/**
 * **Which limit set a paced pool's figure.** One `pool-budget-reached` covers
 * three of them, and they clear on different clocks: the five-hour window in
 * hours, the week at its reset, and the day's share not before the next run.
 * A tie names the window, because the window is what was read and the share is
 * arithmetic on it. `override` is the line an override named in the share's
 * place, which clears only when he moves it or the week resets.
 */
export type PoolHeldBy = 'five-hour' | 'week' | 'day-share' | 'override'

/**
 * The highest of the terms, and which one it was. `null` when no term has a
 * figure. Ties go to the earlier term, so list the windows first.
 */
export function highestTerm(
  terms: readonly (readonly [PoolHeldBy, SpentShare | null])[],
): { readonly percent: SpentShare; readonly held: PoolHeldBy } | null {
  let best: { percent: SpentShare; held: PoolHeldBy } | null = null
  for (const [held, figure] of terms) {
    if (figure !== null && (best === null || figure > best.percent))
      best = { percent: figure, held }
  }
  return best
}

/**
 * The terms of a run that the day share reads. `anchor` is the instant the run
 * began, or `now` for one that has not — the same anchor `weekCapFor` takes.
 */
export type ReaderShareTerms = {
  readonly anchor: Instant
  readonly plan: WeekPlan
  /** `budget.windowCeilingPct`, which the last night reads only when `finalNightTakesAll` is off. */
  readonly ceiling: Percent
  /** His override. It lifts the day share and nothing else. */
  readonly override: boolean
  /**
   * The line his override holds the week to (`RunState.weekOverridePct`).
   * With the override on, it takes the day share's place; absent or `null` is
   * the full lift. Read only while `override` is true.
   */
  readonly overridePct?: Percent | null
  /**
   * The pool's `budget.pace`. `none` leaves the day share out and the pace gap
   * unset, whatever the override says; absent is `day-share`.
   */
  readonly pace?: PoolPace | undefined
}

const paced = (terms: ReaderShareTerms): boolean => terms.pace !== 'none'

/**
 * **The figure a reader-fed pool's ceiling is compared against: the highest
 * of its three limits.**
 *
 * - **The five-hour window**, as read.
 * - **The seven-day window**, as read. The ceiling holds back room on it the
 *   same as on the five-hour one. Claude's pool leaves this term out and lets
 *   the last night spend the whole week; a row started with one percent of the
 *   week left can crash with its work lost, so here the week is a window like
 *   the other one.
 * - **The week against the day's share** — `weekCapPct` for the night,
 *   cumulative at the day the run began in, so about 14.3% a day and 100 on
 *   day 7. Restated on the pool's own scale as `claudePoolPercent` restates
 *   Claude's week, so the pool reads its ceiling exactly at the cap. Always the
 *   night's arithmetic: the noon share and his reserve are measured on Claude
 *   and say nothing about another subscription. Held to 100, because it is a
 *   pace and not a pot: a week at 50% on day 2 is ahead of its share, not
 *   spent past its whole, and only a window read past 100 is overdrawn.
 *
 * The override lifts the day share, as it lifts Claude's; both windows stay.
 * A pool paced `none` has no third term at all, override or not.
 *
 * A week whose stated reset has already passed describes a window that is
 * over, and its figure is left out rather than carried — the rule
 * `codexWindowPercent` applies to a Codex window marked reset. `null` when no
 * term has a figure, which is unread and never over.
 */
export function readerPoolPercent(
  read: PoolWindowRead,
  now: Instant,
  terms: ReaderShareTerms,
  ceilingPct: number,
): SpentShare | null {
  return readerPoolReading(read, now, terms, ceilingPct).percent
}

/**
 * **A paced pool's figure and how far it stands from its pace.** The figure is
 * `readerPoolPercent`'s; `paceGap` is `paceGapOf`'s for the same week; `held`
 * names the term the figure came from.
 */
export function readerPoolReading(
  read: PoolWindowRead,
  now: Instant,
  terms: ReaderShareTerms,
  ceilingPct: number,
): {
  readonly percent: SpentShare | null
  readonly paceGap: number | null
  readonly held?: PoolHeldBy
} {
  const weekLive = read.weekResetsAt === null || read.weekResetsAt > now
  const week = weekLive ? read.week : null

  const pace = week === null ? null : paceTerm(week, read.weekResetsAt, terms, ceilingPct)

  const top = highestTerm([
    ['five-hour', read.fiveHour],
    ['week', week],
    ...(pace === null ? [] : [pace]),
  ])
  return {
    percent: top === null ? null : top.percent,
    paceGap: week === null || !paced(terms) ? null : paceGapOf(week, read.weekResetsAt, terms),
    ...(top === null ? {} : { held: top.held }),
  }
}

/**
 * **The week against the day's share, on the pool's own scale.** `weekCapPct`
 * for the night at the day the run began in; the pool reads its ceiling exactly
 * at the cap. Held to 100, because it is a pace and not a pot.
 *
 * Every paced pool reads its share through here — a reader pool and a Codex
 * pool alike — so there is one copy of the arithmetic. The caller leaves it out
 * when the override is on.
 */
export function daySharePercent(
  week: SpentShare,
  weekResetsAt: Instant | null,
  terms: ReaderShareTerms,
  ceilingPct: number,
): SpentShare {
  return restated(week, nightCap(weekResetsAt, terms), ceilingPct)
}

/**
 * **A paced pool's third term: the day share, or the line his override named
 * in its place.** `null` for a pool paced `none` and for a bare override, which
 * lifts the share and puts nothing in its place.
 *
 * Restated on the pool's scale as the share is, so a pool at `--pct 85` reads
 * its ceiling exactly when its week reaches 85 — the same moment
 * `claudePoolPercent` reads Claude's ceiling at that line.
 */
export function paceTerm(
  week: SpentShare,
  weekResetsAt: Instant | null,
  terms: ReaderShareTerms,
  ceilingPct: number,
): readonly [PoolHeldBy, SpentShare] | null {
  if (!paced(terms)) return null
  if (!terms.override) return ['day-share', daySharePercent(week, weekResetsAt, terms, ceilingPct)]
  const line = terms.overridePct ?? null
  return line === null ? null : ['override', restated(week, line, ceilingPct)]
}

/** A week against a cap, on the pool's own scale. Held to 100: a pace, not a pot. */
const restated = (week: SpentShare, cap: number, ceilingPct: number): SpentShare =>
  cap <= 0 ? spentShare(100) : spentShare(Math.min(100, (week / cap) * ceilingPct))

/**
 * **How far a week stands from its pace, in points of the week, signed.**
 *
 * `cap - week` where `cap` is the night's cumulative share at the run's day. A
 * positive figure is the **shortfall**: the pool is that far behind its pace
 * and a planner may queue past the line by that much. A negative figure is how
 * far **ahead** it is, and is what holds it. Zero is on pace. The override does
 * not change it: it lifts the hold and says nothing about where the week is.
 */
export function paceGapOf(
  week: SpentShare,
  weekResetsAt: Instant | null,
  terms: ReaderShareTerms,
): number {
  return Math.round((nightCap(weekResetsAt, terms) - week) * 10_000) / 10_000
}

function nightCap(weekResetsAt: Instant | null, terms: ReaderShareTerms): number {
  const day = readerDayIndex(terms.anchor, weekResetsAt)
  return weekCapPct(day, terms.plan, 'night', terms.ceiling)
}
