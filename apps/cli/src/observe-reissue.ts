/**
 * Observing the seven-day figure: count the live panes that agree, so a week
 * reset reissued in place is accepted rather than refused as a fall.
 *
 * `classifyWeekFall` in `@positronic/deciding` has a `reissued` answer, but it
 * takes the count of agreeing panes as an argument, and until this file nothing
 * counted them. A caller passing 0 turns every fall into `week.read_rejected`,
 * including the 4 September shape, where four working panes painted a lower
 * figure over an unmoved reset and the window had been reissued.
 *
 * `observeWeek` is one tick of the observing step: the readings the panes gave,
 * the figure the run already holds, and the lines that tick appends. It stays
 * pure; `positronic week --readings <file>` runs it over a recorded tick.
 */

import type { EventDraft, Instant, Percent, WeekPlan, WeekReading, WindowReading, Zone } from '@positronic/deciding'
import { classifyWeekFall, clockFace, instant, paneId, percent, resetDisagreement, weekReading } from '@positronic/deciding'
import { readText } from '@positronic/runtime'

/**
 * How far two readings of one window may sit apart and still agree: two points,
 * the tolerance `classifyWeekFall` names for `agreeing`. Panes do not repaint
 * on one message; on 4 September the working panes wrote 1, 6, 6 and 6 in one
 * minute, and an exact match would have thrown most of that away.
 */
export const AGREEMENT_POINTS = 2

/**
 * How many live readings this tick painted `figure`, within two points.
 *
 * Only payload readings from working panes count. A payload is written by a
 * pane while it spends the window, but its file stays after the pane goes
 * quiet; a scrape (or a reading with no instrument, which means the same)
 * cannot say a pane is live, and idle panes repainting an old figure are one
 * figure copied, not several agreeing.
 */
export function agreeingOn(readings: readonly WindowReading[], figure: Percent): number {
  let count = 0
  for (const r of readings) {
    if (r.kind !== 'reading') continue
    if (r.instrument !== 'payload' || r.paneState !== 'working') continue
    if (r.weekPercent === null || r.weekPercent === undefined) continue
    if (Math.abs(r.weekPercent - figure) > AGREEMENT_POINTS) continue
    count += 1
  }
  return count
}

export type WeekObservation = {
  /** The lines this tick appends, in order: a moved reset first, then the figure's line. */
  readonly lines: readonly EventDraft[]
  /** The weekly figure the run holds after these lines fold. */
  readonly week: WeekReading | null
  /** Observed resets already reported as moved, this one included. */
  readonly resetMovedSaid: ReadonlySet<Instant>
}

/**
 * One tick of observing the weekly figure.
 *
 * - A reset the instrument states that sits more than an hour from the
 *   configured cadence is said once per observed instant (`week.reset_moved`).
 *   `resetMovedSaid` carries what the run has already said, because that line
 *   folds to nothing and the run state cannot be asked.
 * - A figure that moved is classified. A fall two or more live panes agree on,
 *   over an unmoved reset, is `week.reissued`; any other fall without a reset
 *   between is `week.read_rejected`; everything else is `week.read`.
 * - A figure that did not move appends nothing, unless it states a new reset:
 *   the held reading belongs to the window before, so it is written again.
 */
export function observeWeek(input: {
  readonly readings: readonly WindowReading[]
  readonly previous: WeekReading | null
  readonly plan: WeekPlan
  readonly zone: Zone
  readonly now: Instant
  readonly resetMovedSaid?: ReadonlySet<Instant>
}): WeekObservation {
  const { readings, previous, plan, zone, now } = input
  const said = new Set(input.resetMovedSaid ?? [])
  const lines: EventDraft[] = []
  const week = weekReading(readings)
  if (week === null) return { lines, week: previous, resetMovedSaid: said }

  const moved = resetDisagreement(week.resetAt, now, plan, zone)
  if (moved !== null && !said.has(moved.observed)) {
    said.add(moved.observed)
    lines.push({ at: now, kind: 'week.reset_moved', configured: moved.configured, observed: moved.observed })
  }

  if (week.percent === previous?.percent && (week.resetAt === null || week.resetAt === previous.resetAt)) {
    return { lines, week: previous, resetMovedSaid: said }
  }

  const agreeing = agreeingOn(readings, week.percent)
  const fall = classifyWeekFall(previous, { percent: week.percent, readAt: now, resetAt: week.resetAt }, plan, zone, agreeing)
  const held: WeekReading = { percent: week.percent, from: week.from, readAt: now, resetAt: week.resetAt }

  switch (fall) {
    case 'unpainted':
      lines.push({
        at: now,
        kind: 'week.read_rejected',
        percent: week.percent,
        from: week.from,
        why: `a seven-day figure of ${String(week.percent)} is below the ${String(previous?.percent)} already read, and no reset stands between them`,
      })
      return { lines, week: previous, resetMovedSaid: said }
    case 'reissued':
      lines.push({ at: now, kind: 'week.reissued', percent: week.percent, from: week.from, resetAt: week.resetAt, agreeing })
      return { lines, week: held, resetMovedSaid: said }
    case 'rose':
    case 'held':
    case 'reset':
      lines.push({ at: now, kind: 'week.read', percent: week.percent, from: week.from, resetAt: week.resetAt })
      return { lines, week: held, resetMovedSaid: said }
  }
}

/** What `positronic week --readings` adds to the report. */
export type ObservedReport = {
  readonly lines: readonly Record<string, unknown>[]
  /** The weekly percent the run holds after the tick, or `null` when nothing was read. */
  readonly weekPct: number | null
}

const iso = (at: Instant): string => new Date(at).toISOString()

/** A line with its instants written as ISO times, which is how a person reads them. */
function shown(line: EventDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { ...line, at: iso(line.at) }
  for (const key of ['resetAt', 'configured', 'observed'] as const) {
    const value = out[key]
    if (typeof value === 'number') out[key] = iso(instant(value))
  }
  return out
}

export function observedReport(observation: WeekObservation): ObservedReport {
  return { lines: observation.lines.map(shown), weekPct: observation.week?.percent ?? null }
}

export function observedText(report: ObservedReport): string {
  if (report.lines.length === 0) return `no line; week stays ${String(report.weekPct ?? 'unread')}`
  const said = report.lines.map((line) => {
    const rest = Object.entries(line).filter(([key]) => key !== 'kind' && key !== 'at')
    return `${String(line['kind'])} ${rest.map(([key, value]) => `${key}=${String(value)}`).join(' ')}`
  })
  return `${said.join('; ')}; week now ${String(report.weekPct ?? 'unread')}`
}

/**
 * One recorded tick, as `positronic week --readings <file>` reads it: the
 * figure the run held before (`previous`, or `null`) and the readings the panes
 * gave (`readings`, the array a `window.read` line carries). Instants may be
 * epoch milliseconds, as the run log writes them, or ISO times with a zone.
 */
export type RecordedTick = {
  readonly previous: WeekReading | null
  readonly readings: readonly WindowReading[]
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

function instantField(value: unknown, where: string): Instant {
  if (typeof value === 'number' && Number.isFinite(value)) return instant(value)
  if (typeof value === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))) return instant(Date.parse(value))
  throw new Error(`${where} needs an instant: epoch milliseconds or an ISO time with Z or an offset`)
}

const nullableInstant = (value: unknown, where: string): Instant | null =>
  value === null || value === undefined ? null : instantField(value, where)

function percentField(value: unknown, where: string): Percent {
  if (typeof value !== 'number') throw new Error(`${where} needs a percent from 0 to 100`)
  return percent(value)
}

function readingOf(value: unknown, index: number): WindowReading {
  const where = `readings[${String(index)}]`
  if (!isObject(value)) throw new Error(`${where} must be an object`)
  if (typeof value['source'] !== 'string') throw new Error(`${where}.source needs a pane id`)
  const source = paneId(value['source'])
  if (value['kind'] === 'absent') return { kind: 'absent', source }
  const paneState = value['paneState']
  if (paneState !== 'working' && paneState !== 'idle' && paneState !== 'done') throw new Error(`${where}.paneState must be working, idle or done`)
  const instrument = value['instrument'] ?? 'scrape'
  if (instrument !== 'payload' && instrument !== 'scrape') throw new Error(`${where}.instrument must be payload or scrape`)
  if (typeof value['resetFace'] !== 'string' || value['resetFace'] === '') throw new Error(`${where}.resetFace needs the five-hour face the pane painted, such as 2:00pm`)
  const weekPercent = value['weekPercent'] === null || value['weekPercent'] === undefined ? null : percentField(value['weekPercent'], `${where}.weekPercent`)
  return {
    kind: 'reading',
    percent: percentField(value['percent'], `${where}.percent`),
    resetFace: clockFace(value['resetFace']),
    resetAt: nullableInstant(value['resetAt'], `${where}.resetAt`),
    weekPercent,
    weekResetAt: nullableInstant(value['weekResetAt'], `${where}.weekResetAt`),
    instrument,
    readAt: instantField(value['readAt'], `${where}.readAt`),
    source,
    paneState,
  }
}

function previousOf(value: unknown): WeekReading | null {
  if (value === null || value === undefined) return null
  if (!isObject(value)) throw new Error('previous must be an object or null')
  if (typeof value['from'] !== 'string') throw new Error('previous.from needs a pane id')
  return {
    percent: percentField(value['percent'], 'previous.percent'),
    from: paneId(value['from']),
    readAt: instantField(value['readAt'], 'previous.readAt'),
    resetAt: nullableInstant(value['resetAt'], 'previous.resetAt'),
  }
}

export function parseTick(text: string): RecordedTick {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { throw new Error('--readings needs a JSON file') }
  if (!isObject(raw) || !Array.isArray(raw['readings'])) throw new Error('--readings needs a JSON object with a readings array')
  return { previous: previousOf(raw['previous']), readings: raw['readings'].map(readingOf) }
}

export async function readTick(path: string): Promise<RecordedTick> {
  const text = await readText(path)
  if (text === null) throw new Error(`--readings found no file at ${path}`)
  return parseTick(text)
}
