/**
 * §5.1 — a window reading cannot be read without the clock.
 *
 * Claude Code paints the window figure into the pane's status bar as a clock
 * face with no date, no offset, and no timestamp on the reading itself:
 *
 * ```
 * 5h 100% →12:00am
 * ```
 *
 * So a window reading is a screen-scrape of a TUI, and everything here follows
 * from that. An idle pane repaints whatever it last saw, forever, and nothing
 * inside the pane says how old the line is. **The reset face is the only
 * freshness signal there is.**
 */

import { UnreadableClockFace } from './errors.js'
import type { ClockFace, Instant, PaneId, Percent, Zone } from './primitives.js'
import { clockFace as makeClockFace, hours, instant, mins, plusDuration, since, zone as makeZone } from './primitives.js'

export const WINDOW_LENGTH = hours(5)

/** The gap between the pane painting a line and the daemon reading it. */
export const WINDOW_SLACK = mins(10)

const HORIZON = plusDuration(WINDOW_LENGTH, WINDOW_SLACK)

export type WindowReading =
  | {
      readonly kind: 'reading'
      /** How much of the window is **spent**. 100 is exhausted. */
      readonly percent: Percent
      /** '12:00am' — exactly what the pane painted. */
      readonly resetFace: ClockFace
      /**
       * **When the five-hour window resets, as an instant.**
       *
       * `resetFace` is a clock face with no date, so every reader that wants a
       * moment has to resolve it against a zone and then throw the reading away
       * if the answer lands too far out. An instrument that reports its reset as
       * an epoch needs none of that, and this is where such a reset lands.
       *
       * `null` is *nobody read one*, which is not *the window has no reset* —
       * §5.8's distinction, the same one `weekPercent` draws one field below.
       *
       * Optional because a reading written before this field is still a
       * reading: the frozen 23 August fixture carries none and is not edited
       * again. Nothing folds it and no decision reads it, so a log replayed
       * without it decides exactly what it decided before.
       */
      readonly resetAt?: Instant | null
      /**
       * **How much of the seven-day window is spent, and it has no face.**
       *
       * The status bar paints `5h 3% →1:00pm 7d 0%`: the weekly figure carries
       * a percentage and nothing else. `parseStatusLine` has captured it since
       * M1 and `readingOf` dropped it on the floor, so no `7d` figure appears
       * anywhere in any run log — and on 30 August the limit he was actually
       * managing was one only he could see.
       *
       * `null` is a pane that painted no weekly figure, which is not a pane
       * that painted nothing spent — §5.8's distinction, one field over.
       *
       * Optional because a reading written before this field is still a
       * reading: the frozen 23 August fixture carries none and is not edited
       * again, and `readingOf` — the only producer — always sets it. Absent and
       * `null` mean the same thing here, which is *nobody read one*.
       */
      readonly weekPercent?: Percent | null
      /**
       * **When the seven-day window resets, as an instant.**
       *
       * The weekly figure is painted with no face at all, so the core gives it
       * no reset and every reader that needs one derives it from the configured
       * cadence. An instrument that reports the weekly reset as an epoch can say
       * it outright, and a reading that came from one carries it here.
       *
       * `null` is *nobody read one*. It is **not** a face and must never be
       * resolved as one: `isCurrent` stays pointed at the five-hour figure
       * alone, for the reason `weekReading` gives below.
       *
       * **Not the same thing as `weekResetAt` in `week.ts`**, which shares this
       * name and answers a different question: that function computes the reset
       * the *configured cadence* implies, where this field is the reset an
       * *instrument* stated. They can disagree, and the whole point of carrying
       * this one is that a later reader can see that they do.
       *
       * Optional because a reading written before this field is still a
       * reading: the frozen 23 August fixture carries none and is not edited
       * again, and `readingOf` — the only producer — always sets it. Absent and
       * `null` mean the same thing here, which is *nobody read one*. It **is**
       * folded, by the same chain `weekPercent` travels — `weekReading` puts it
       * on a `WeekReading` and `week.read` carries it into `RunState` — but the
       * fold coerces a missing value to `null`, so replaying a log written
       * before the field lands on exactly the state it landed on before. No
       * decision reads it.
       */
      readonly weekResetAt?: Instant | null
      /**
       * **Which kind of instrument answered.**
       *
       * A reading should come from the instrument with the most information;
       * half of it
       * is owed: *"a reading names the source it was read from, and the source
       * is not the instrument."* `source` is a pane. Two very different things
       * can be read off one pane — a status bar, which paints a percentage and
       * a clock face with no date, and a status-line payload, which states both
       * windows and both resets as epochs — and until this field they arrived
       * indistinguishable.
       *
       * `'payload'` is a reading whose figures came from a payload a pane wrote
       * while it was working. `'scrape'` is the fallback, and is what the status
       * bar gives.
       *
       * Optional because a reading written before this field is still a
       * reading: the frozen 23 August fixture carries none and is not edited
       * again. **Absent means `'scrape'`** — everything read before a payload
       * could be was scraped off a pane, so the default is a fact about the
       * record rather than a convenience.
       *
       * Nothing folds it and no decision reads it yet, so a log replayed
       * without it decides exactly what it decided before.
       */
      readonly instrument?: 'payload' | 'scrape'
      /** When WE read the pane. **Not** the reading's age. */
      readonly readAt: Instant
      readonly source: PaneId
      readonly paneState: 'working' | 'idle' | 'done'
    }
  | { readonly kind: 'absent'; readonly source: PaneId }

/** A clock face, once read: 24-hour time, no date. */
export type ClockTime = { readonly hour: number; readonly minute: number }

const FACE = /^(\d{1,2}):(\d{2})\s*(am|pm)$/i

/**
 * '12:00am' → `{ hour: 0, minute: 0 }`. `null` when the pane painted something
 * this does not recognise, which is a fact about the status bar rather than an
 * error — §5.1 wants that answered as `unparseable`, not thrown.
 */
export function parseClockFace(face: ClockFace): ClockTime | null {
  const m = FACE.exec(face.trim())
  if (m === null) return null

  const rawHour = Number(m[1])
  const minute = Number(m[2])
  const meridiem = (m[3] ?? '').toLowerCase()

  if (rawHour < 1 || rawHour > 12) return null
  if (minute > 59) return null

  const hour = meridiem === 'am' ? rawHour % 12 : (rawHour % 12) + 12
  return { hour, minute }
}

const PARTS = new Map<string, Intl.DateTimeFormat>()

function formatterFor(zone: Zone): Intl.DateTimeFormat {
  const cached = PARTS.get(zone)
  if (cached !== undefined) return cached
  const made = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  PARTS.set(zone, made)
  return made
}

export type Wall = {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
}

/**
 * Exported because the seven-day window needs the same zone arithmetic and may
 * not write a second copy of it. `week.ts` reads the wall clock and names an
 * instant from one; it does not read a clock face, which is the whole
 * difference between the two windows.
 */
export function wallAt(at: Instant, zone: Zone): Wall {
  const known = WALLS.get(zone)?.get(at)
  if (known !== undefined) return known
  const wall = readWall(at, zone)
  const walls = WALLS.get(zone) ?? new Map<Instant, Wall>()
  // Each tick brings a new `now`, so the walls are dropped before they pile up.
  if (walls.size >= WALLS_KEPT) walls.clear()
  WALLS.set(zone, walls.set(at, wall))
  return wall
}

/**
 * The walls already read, by zone. Reading one through `Intl` is slow, and the weekly cap
 * reads 15 for each waiting row it weighs: the same few day boundaries every time.
 */
const WALLS = new Map<Zone, Map<Instant, Wall>>()
const WALLS_KEPT = 1_000

function readWall(at: Instant, zone: Zone): Wall {
  const parts = formatterFor(zone).formatToParts(new Date(at))
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type)
    return found === undefined ? 0 : Number(found.value)
  }
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  }
}

/**
 * The calendar date the zone is showing at that instant, `YYYY-MM-DD`.
 *
 * UTC would do for most of a day and be wrong for the rest of it: a proposal
 * filed at 20:00 in New York is filed *today*, and `toISOString().slice(0, 10)`
 * dates it tomorrow. The zone is an argument here for the same reason it is an
 * argument everywhere else in this file.
 */
export function dateIn(at: Instant, zone: Zone): string {
  const w = wallAt(at, zone)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`
}

/**
 * The zone's offset at an instant, in milliseconds. Derived by reading the wall
 * clock the zone shows and subtracting — there is no offset lookup in the
 * platform, and this is what every correct implementation does.
 */
function offsetAt(at: Instant, zone: Zone): number {
  const w = wallAt(at, zone)
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - at
}

/**
 * A wall-clock reading in a zone → the instant it names. Two passes, because
 * the offset that applies is the one at the answer, not the one at the guess.
 *
 * On a fall-back the named local time happens twice and this takes the earlier
 * occurrence. On a spring-forward gap it does not happen at all, the second
 * pass lands on a different wall time, and this settles on the instant
 * immediately after the jump rather than throwing — the conservative answer for
 * a reset time, and the one that keeps `resolveFace` total.
 */
export function instantOfWall(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: Zone,
): Instant {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const first = instant(guess - offsetAt(instant(guess), zone))
  const second = instant(guess - offsetAt(first, zone))

  const landed = wallAt(second, zone)
  if (landed.hour === hour && landed.minute === minute) return second

  return first
}

/**
 * '12:00am' → the next Instant carrying that clock face, at or after `now`.
 * Pure: the zone is an argument, never the machine's default.
 */
export function resolveFace(face: ClockFace, now: Instant, zone: Zone): Instant {
  const time = parseClockFace(face)
  if (time === null) throw UnreadableClockFace.painted(face)

  const here = wallAt(now, zone)
  const today = instantOfWall(here.year, here.month, here.day, time.hour, time.minute, zone)
  if (today >= now) return today

  return instantOfWall(here.year, here.month, here.day + 1, time.hour, time.minute, zone)
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * The reset as Codex and Claude Code print it: `8:39 PM`, `3am`,
 * `Dec 12th, 2026 4:00 AM`, `Sep 29 at 5am`, each with or without
 * `(America/New_York)` after it.
 */
const LIMIT_FACE =
  /^(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([\w+\-/]+)\))?$/i

const HALF_A_YEAR = hours(24 * 182)

/** The zone a limit line names after its time, or the run's when it names none this can read. */
function zoneNamed(name: string | undefined, fallback: Zone): Zone {
  if (name === undefined) return fallback
  try {
    const named = makeZone(name)
    formatterFor(named)
    return named
  } catch {
    return fallback
  }
}

/**
 * **When the limit a pane names lifts**, or `null` when the line does not say.
 *
 * A dated face is the instant it names. A bare one is its next occurrence, and
 * only inside a window's length: a window never resets further out than that, so
 * `8:39 PM` read at 8:40 PM is a line left on the screen, not a limit until
 * tomorrow night. A reset already past is `null` for the same reason. The caller
 * then asks the meter, or asks again soon.
 *
 * The run of 11 December 2026 read a bare `8:39 PM` in UTC, put it 21 hours out,
 * and dropped it.
 */
export function limitResetOf(face: string, now: Instant, zone: Zone): Instant | null {
  const m = LIMIT_FACE.exec(face.trim().replace(/\s+/g, ' '))
  if (m === null) return null
  const [, monthName, day, year, hour, minute, meridiem, named] = m
  const time = parseClockFace(makeClockFace(`${String(hour)}:${minute ?? '00'} ${String(meridiem)}`))
  if (time === null) return null
  const at = zoneNamed(named, zone)

  if (monthName === undefined) {
    const next = resolveFace(makeClockFace(`${String(hour)}:${minute ?? '00'} ${String(meridiem)}`), now, at)
    return next > now && since(next, now) <= HORIZON ? next : null
  }
  const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1
  if (month === 0 || Number(day) < 1 || Number(day) > 31) return null
  const on = (y: number): Instant => instantOfWall(y, month, Number(day), time.hour, time.minute, at)
  const said = on(year === undefined ? wallAt(now, at).year : Number(year))
  /** A line with no year read on 31 December names a day in January of the next one. */
  const reset = year === undefined && since(now, said) > HALF_A_YEAR ? on(wallAt(now, at).year + 1) : said
  return reset > now ? reset : null
}

/**
 * A live five-hour window always resets within five hours. Resolve the face to
 * its next occurrence and discard the reading if that lands further out than
 * `WINDOW_LENGTH + WINDOW_SLACK`.
 *
 * At 05:02 on 23 August the one recorded reading said `12:00am`, which resolves
 * to the *following* midnight — nineteen hours out, near four times the horizon
 * — so it is discarded and the answer is `unknown`.
 *
 * A reading with no readable reset face cannot be shown to be current, so it is
 * not a candidate at all. A bare percentage could have come from any window.
 */
export function isCurrent(r: WindowReading, now: Instant, zone: Zone): boolean {
  if (r.kind === 'absent') return false
  if (parseClockFace(r.resetFace) === null) return false
  return since(resolveFace(r.resetFace, now, zone), now) <= HORIZON
}

/**
 * **What the panes say about the seven-day window, and why the five-hour rule
 * is not reused on it.**
 *
 * `isCurrent` exists because a bare percentage could have come from any window:
 * the reset face is the only evidence a five-hour reading is about the window
 * running now, and a face resolving past the window's own length is a reading
 * describing a window that no longer exists. **The weekly figure has no face
 * and must not be given one.** Its reset is a configured cadence — Tuesdays at
 * 05:00, decision 59 — which is a fact about the account rather than something
 * scraped off a pane, and a fake face here would be the invention `readingOf`
 * already refuses to make for the five-hour figure.
 *
 * So a pane the five-hour rule threw away is still read for this. A frozen pane
 * painted its weekly figure at the same moment it painted its face, and nine
 * hours is most of a five-hour window and a fourteenth of a week. The figure
 * only rises inside a week, so an old reading is a **lower bound** rather than
 * a wrong answer, and the highest of the bounds is the best of them. Taking the
 * highest also errs toward refusing to start, which is the direction a cap
 * should err in.
 *
 * `readAt` travels with it because nothing inside the figure says when it was
 * read — the same rule, and for the same reason, as `WindowReading.readAt`.
 *
 * `resetAt` travels with it for the opposite reason: the reset is the one thing
 * an instrument can state and a face cannot, and it belongs to the reading the
 * figure was taken from rather than to the set.
 *
 * **The lower-bound argument holds inside one instrument and not across two**,
 * which is what `weekReading` below now turns on. See its own comment.
 */
export type WeekReading = {
  readonly percent: Percent
  readonly from: PaneId
  readonly readAt: Instant
  /**
   * **When this week's window resets, as the instrument said it does.**
   *
   * Required and nullable rather than optional, and that is deliberate:
   * `weekReading` below is the only thing that builds a `WeekReading`, and it
   * always has an answer — the reset of the reading it took the figure from.
   * So there is no such thing as a `WeekReading` written before this field and
   * no default to document.
   *
   * `null` is *nobody read one*, which is what a scraped status line can
   * honestly say, since a scrape carries no weekly reset at all. It is not a
   * face, nothing resolves it, and no decision reads it yet.
   */
  readonly resetAt: Instant | null
}

/** The `reading` arm on its own, so a filter can be typed against it. */
type Reading = Extract<WindowReading, { readonly kind: 'reading' }>

/**
 * The highest weekly figure among the readings this wants, or `null` when none
 * of them carried one. A reading with no weekly figure is not a candidate: it
 * is a pane that painted none, which §5.8 keeps apart from a pane that painted
 * nothing spent.
 */
function highestWeek(
  readings: readonly WindowReading[],
  wanted: (r: Reading) => boolean,
): WeekReading | null {
  let best: WeekReading | null = null
  for (const r of readings) {
    if (r.kind !== 'reading') continue
    if (r.paneState === 'idle') continue
    if (r.weekPercent === null || r.weekPercent === undefined) continue
    if (!wanted(r)) continue
    if (best === null || r.weekPercent > best.percent) {
      /** The reset of *this* reading — the one the figure came from, not the set's. */
      best = {
        percent: r.weekPercent,
        from: r.source,
        readAt: r.readAt,
        resetAt: r.weekResetAt ?? null,
      }
    }
  }
  return best
}

/**
 * **The highest of the working payload readings, and the working scrape only
 * when there are none.**
 *
 * Taking the highest across everything was the right rule while every reading
 * came off a status bar. It rests on the figure being a lower bound: a pane
 * repaints its last line forever, the weekly figure only rises inside a week,
 * so a stale pane understates and the highest understates least. That argument
 * holds inside one instrument. It does not hold across two.
 *
 * An idle pane's payload is a *copy* of a reading taken hours ago, and a copy
 * of a figure is not a lower bound on anything — it is the figure that pane
 * last saw, and the account has moved since. On 4 September three panes that
 * had not been spoken to since 15:53 wrote 46, 47 and 48 while four that were
 * working that minute wrote 1 and 6, all seven naming the same Tuesday reset.
 * Taking the highest of the seven answers 48, and 48 is a figure no instrument
 * measured — it is what one instrument remembered. His ruling on the pane that
 * evening was the low one: *"we treat this as day four and we can spend up the
 * usage."*
 *
 * `paneState === 'idle'` is removed first, because its figure is evidence the
 * pane last saw rather than a current measurement, regardless of instrument.
 * `instrument === 'payload'` then decides between working readings. A payload
 * reading is a figure measured now and a scrape is a figure read off a bar with
 * no date on it. Among the measured ones, the highest — the same
 * erring-toward-refusal the old rule had, now over a set where it means
 * something. With no working payload, a working scrape remains the lower-bound
 * fallback.
 *
 * A payload reading that carried no weekly figure does not suppress the
 * fallback. It is a measurement of the five-hour window and silence about the
 * seven-day one, and silence is not an answer to prefer over a scrape's.
 *
 * `instrument` absent means `'scrape'` — the frozen 23 August fixture carries
 * none, and everything read before a payload could be was read off a bar.
 */
export function weekReading(readings: readonly WindowReading[]): WeekReading | null {
  const measured = highestWeek(readings, (r) => r.instrument === 'payload')
  if (measured !== null) return measured

  return highestWeek(readings, () => true)
}
