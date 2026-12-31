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
 * file is the two pure halves of using one: `readPoolPrint` reads what the
 * command printed, and `readerPoolReading` turns that into the one figure a
 * pool's ceiling is compared against. Running the command is I/O and lives in
 * the daemon and the CLI.
 */

import type { PoolPace } from './config.js'
import type { Instant, Percent, SpentShare } from './primitives.js'
import { hours, instant, spentShare } from './primitives.js'
import type { WeekPlan } from './week.js'
import { DAYS_IN_THE_WEEK, weekCapPct } from './week.js'

/**
 * **What a reader command prints in version 1**, as the core reads it.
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

  const readAt = takenAt(p.readAt)
  return {
    fiveHour,
    week,
    weekResetsAt: resets,
    ...(readAt === null ? {} : { readAt }),
    ...(isStale(p.stale) ? { stale: true as const } : {}),
  }
}

/**
 * **One window of a version 2 answer.** `minutes` is its length and `name` is
 * the provider's word for it, which the log repeats. `resetsAt` is `null` for a
 * window nobody has used, as in version 1.
 */
export type PoolWindow = {
  readonly name: string
  readonly minutes: number
  readonly percent: SpentShare
  readonly resetsAt: Instant | null
}

/** A version 2 answer: every window the provider has, with version 1's `readAt` and `stale`. */
export type PoolWindowsRead = {
  readonly windows: readonly PoolWindow[]
  readonly readAt?: Instant
  readonly stale?: true
}

export type PoolRead = PoolWindowRead | PoolWindowsRead

/** `why` opens with the field at fault and quotes nothing the command printed. */
export type PoolPrint =
  | { readonly kind: 'read'; readonly read: PoolRead }
  | { readonly kind: 'refused'; readonly why: string }

/** A print of either version. One with no `version` is version 1, which is what every reader printed before 2. */
export function readPoolPrint(print: unknown): PoolPrint {
  if (!isObject(print)) return refused('the answer must be a JSON object')
  const version = Object.hasOwn(print, 'version') ? print['version'] : 1
  if (version === 2) return windowsPrint(print)
  if (version !== 1) return refused('version must be 1 or 2')
  const read = poolWindowOf(print)
  return read === null ? refused(versionOneFault(print)) : { kind: 'read', read }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const refused = (why: string): PoolPrint => ({ kind: 'refused', why })

/** The field `poolWindowOf` refused a print for. */
function versionOneFault(print: Readonly<Record<string, unknown>>): string {
  for (const field of ['fiveHourPct', 'weekPct']) {
    if (figureOf(print[field]) === undefined) return `${field} must be a number`
  }
  return resetOf(print['resetsAt']) === undefined
    ? `resetsAt ${RESET_RULE}`
    : 'fiveHourPct or weekPct must be given'
}

const RESET_RULE = 'must be epoch milliseconds, an ISO 8601 time, or null'
const MAX_WINDOW_NAME = 64

function windowsPrint(print: Readonly<Record<string, unknown>>): PoolPrint {
  const listed = print['windows']
  if (!Array.isArray(listed) || listed.length === 0) return refused('windows must list at least one window')
  const windows: PoolWindow[] = []
  for (const [index, value] of (listed as readonly unknown[]).entries()) {
    const window = windowOf(value)
    if (typeof window === 'string') return refused(`windows[${index}]${window}`)
    if (windows.some(({ name }) => name === window.name)) {
      return refused(`windows[${index}].name must differ from every other window's`)
    }
    windows.push(window)
  }
  const readAt = takenAt(print['readAt'])
  return {
    kind: 'read',
    read: {
      windows,
      ...(readAt === null ? {} : { readAt }),
      ...(isStale(print['stale']) ? { stale: true as const } : {}),
    },
  }
}

/** The window, or the field at fault and what it must be. */
function windowOf(value: unknown): PoolWindow | string {
  if (!isObject(value)) return ' must be an object'
  const { name, minutes, percent, resetsAt } = value
  if (typeof name !== 'string' || name.trim() === '' || name.length > MAX_WINDOW_NAME || /\p{Cc}/u.test(name)) {
    return `.name must be one line of 1 to ${MAX_WINDOW_NAME} characters`
  }
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) {
    return '.minutes must be the length of the window, a whole number above 0'
  }
  if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100)) return '.percent must be a number from 0 to 100'
  // Epoch seconds would read as a reset long past, and the window would be left out as over.
  const resets = resetsAt === null ? null : takenAt(resetsAt)
  if (resets === null && resetsAt !== null) return `.resetsAt ${RESET_RULE}`
  return { name, minutes, percent: spentShare(percent), resetsAt: resets }
}

const isStale = (value: unknown): boolean => value === true || (typeof value === 'string' && value !== '')

/** September 2001 in epoch milliseconds, and some 30,000 years from now in epoch seconds. */
const EARLIEST_MILLISECONDS = 1_000_000_000_000

/** The last instant a `Date` can hold. */
const LATEST_MILLISECONDS = 8_640_000_000_000_000

/** A time a print states, in milliseconds or ISO 8601; `null` when it does not say so usably. */
function takenAt(value: unknown): Instant | null {
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return at >= EARLIEST_MILLISECONDS && at <= LATEST_MILLISECONDS ? instant(Math.floor(at)) : null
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
export function highestTerm<Held = PoolHeldBy>(
  terms: readonly (readonly [Held, SpentShare | null])[],
): { readonly percent: SpentShare; readonly held: Held } | null {
  let best: { percent: SpentShare; held: Held } | null = null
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
 * of its limits.** Version 1 has the three below. Version 2 has every window it
 * lists, and the day's share of each one that is seven days long.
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
  read: PoolRead,
  now: Instant,
  terms: ReaderShareTerms,
  ceilingPct: number,
): SpentShare | null {
  return readerPoolReading(read, now, terms, ceilingPct).percent
}

const FIVE_HOURS_MIN = 5 * 60
const SEVEN_DAYS_MIN = DAYS_IN_THE_WEEK * 24 * 60

/** Either version as one list. Version 1 states no five-hour reset, so that window is always live. */
function windowsIn(read: PoolRead): readonly PoolWindow[] {
  if ('windows' in read) return read.windows
  const { fiveHour, week, weekResetsAt } = read
  return [
    ...(fiveHour === null ? [] : [{ name: 'five-hour', minutes: FIVE_HOURS_MIN, percent: fiveHour, resetsAt: null }]),
    ...(week === null ? [] : [{ name: 'week', minutes: SEVEN_DAYS_MIN, percent: week, resetsAt: weekResetsAt }]),
  ]
}

/** `PoolHeldBy` names two lengths. A window of any other length is known by its own name alone. */
const heldByLength = (minutes: number): { readonly held?: PoolHeldBy } =>
  minutes === FIVE_HOURS_MIN ? { held: 'five-hour' } : minutes === SEVEN_DAYS_MIN ? { held: 'week' } : {}

/**
 * **A paced pool's figure, how far it stands from its pace, and what holds it.**
 *
 * One rule chooses the window that stops work, for either version: the highest
 * figure among the live windows and the day shares. A tie goes to a window
 * before a share, then to the one listed first. `window` is that window's name,
 * or the name of the week a share was measured on; `held` says which kind of
 * limit it was, and is absent for a window that is neither five hours nor seven
 * days long.
 *
 * `paceGap` is `paceGapOf`'s, the smallest when there are two weeks.
 */
export function readerPoolReading(
  read: PoolRead,
  now: Instant,
  terms: ReaderShareTerms,
  ceilingPct: number,
): {
  readonly percent: SpentShare | null
  readonly paceGap: number | null
  readonly held?: PoolHeldBy
  readonly window?: string
  readonly resetsAt?: Instant | null
  readonly reportedPercent?: SpentShare
  readonly limitPct?: number
} {
  const live = windowsIn(read).filter(({ resetsAt }) => resetsAt === null || resetsAt > now)
  const weeks = live.filter(({ minutes }) => minutes === SEVEN_DAYS_MIN)
  const top = highestTerm<{ readonly held?: PoolHeldBy; readonly window: string; readonly resetsAt: Instant | null; readonly reportedPercent: SpentShare; readonly limitPct: number }>([
    ...live.map((w) => [{ ...heldByLength(w.minutes), window: w.name, resetsAt: w.resetsAt, reportedPercent: w.percent, limitPct: ceilingPct }, w.percent] as const),
    ...weeks.flatMap((w) => {
      const pace = paceTerm(w.percent, w.resetsAt, terms, ceilingPct)
      return pace === null ? [] : [[{ held: pace[0], window: w.name, resetsAt: w.resetsAt, reportedPercent: w.percent,
        limitPct: pace[0] === 'override' ? terms.overridePct ?? ceilingPct : nightCap(w.resetsAt, terms) }, pace[1]] as const]
    }),
  ])
  const gaps = paced(terms) ? weeks.map((w) => paceGapOf(w.percent, w.resetsAt, terms)) : []
  return {
    percent: top === null ? null : top.percent,
    paceGap: gaps.length === 0 ? null : Math.min(...gaps),
    ...(top === null ? {} : top.held),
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
