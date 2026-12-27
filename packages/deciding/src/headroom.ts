/**
 * §5.1 — the only way to get a number out of window readings.
 *
 * There is no `.percent` getter on the outside, so no call site can read a
 * stale figure by accident. Everything that wants to know how much window is
 * left asks this, and gets an answer that has already discarded what it could
 * not show to be current.
 */

import { DEFAULT_WINDOW_CEILING_PCT } from '@positronic/records'
import type { PoolsConfig } from './config.js'
import type {
  CostPerPoint,
  Dollars,
  Duration,
  Instant,
  PaneId,
  Percent,
  Zone,
} from './primitives.js'
import { atPoints, instant, isBefore, mins, percent, since } from './primitives.js'
import type { WindowReading } from './window.js'
import { WINDOW_LENGTH, isCurrent, parseClockFace, resolveFace } from './window.js'

/**
 * The share of a window this system will spend before it holds. Config's
 * Claude pool's `budget.ceilingPct` can override it.
 *
 * 85 is the figure the spec's own arithmetic implies. Appendix A checkpoint 1
 * reads 42% spent and §5.9 calls the same moment 43 points of headroom, and
 * `85 − 42 = 43`. Checkpoint 2's 87% is then over it, which is what Appendix A
 * says that reading is.
 */
export const WINDOW_CEILING_PCT: Percent = percent(DEFAULT_WINDOW_CEILING_PCT)

/** The pool's window ceiling takes priority over the seed. Older installs wrote 1 as a placeholder. */
export function claudeWindowCeiling(pools?: PoolsConfig, seed: number = WINDOW_CEILING_PCT): Percent {
  const budget = pools?.['claude']?.budget
  if (budget?.shape === 'window') return percent(budget.ceilingPct)
  return seed === 1 ? WINDOW_CEILING_PCT : percent(seed)
}

export type Headroom =
  | { readonly kind: 'unknown'; readonly why: 'no-panes' | 'all-stale' | 'unparseable' }
  | {
      readonly kind: 'room'
      readonly dollars: Dollars
      readonly until: Instant
      readonly from: PaneId
      /**
       * What a **fresh** window is worth at this rate — the whole ceiling,
       * because a reset takes the used points back to nothing.
       *
       * `dollars` is what is left of the window that is running out; this is
       * what replaces it at `until`. Carrying both is what lets `commitment`
       * ask *which window pays for this task* without knowing the rate or the
       * ceiling, neither of which belongs on that side of the seam.
       */
      readonly afterReset: Dollars
      /**
       * What is left of this window before it is **exhausted** rather than
       * before it hits the ceiling — `(100 − used) × rate`.
       *
       * The ceiling's fifteen points are room held back for him, in a window
       * he shares. A window that is about to reset has nothing to hold it back
       * *for*, so this is the figure that binds a task the current window is
       * about to stop being responsible for. See `payingWindow`.
       */
      readonly toExhaustion: Dollars
    }
  | { readonly kind: 'full'; readonly until: Instant; readonly from: PaneId }

type Live = Extract<WindowReading, { kind: 'reading' }>

/**
 * A pane that painted nothing we could scrape, or painted a reset face we
 * cannot read. Either way its status bar did not parse, which is a different
 * fact from a reading that parsed and turned out to be old.
 */
function isUnparseable(r: WindowReading): boolean {
  return r.kind === 'absent' || parseClockFace(r.resetFace) === null
}

/**
 * Prefer a `working` pane — its line is being repainted. Otherwise take the
 * highest, which errs toward refusing to start.
 */
function pick(current: readonly Live[]): Live | null {
  const working = current.filter((r) => r.paneState === 'working')
  const pool = working.length > 0 ? working : current

  let best: Live | null = null
  for (const r of pool) {
    if (best === null || r.percent > best.percent) best = r
  }
  return best
}

/**
 * What `headroom` threw away to reach its answer, and why.
 *
 * §7 row 3 is the stale-pane veto — the failure that took the night of 23
 * August twice — and the fix for it was to *discard* a reading the daemon
 * could not show to be current. `window.stale_ignored` has been in the `Event`
 * union and in `reduce` since M1 with **no producer**, so the core did the
 * right thing and wrote no record of having done it. A run cannot tell you it
 * ignored a frozen pane if nothing ever asked it what it ignored.
 *
 * `null` means nothing was discarded. That is different from *discarded
 * nothing*: a run with no panes at all has nothing to report and returns
 * `null`, because `no-panes` is already `Headroom.unknown` and repeating it as
 * an ignored-readings event would be noise on every tick of an idle machine.
 */
export type Ignored = {
  readonly readings: readonly WindowReading[]
  readonly why: Extract<Headroom, { readonly kind: 'unknown' }>['why']
}

/**
 * The one place the current-reading rule lives. Both exports below read it, so
 * the answer and the record of what it cost can never drift apart — which they
 * would the moment the discard rule was written twice.
 */
function sift(
  readings: readonly WindowReading[],
  now: Instant,
  zone: Zone,
): { readonly chosen: Live | null; readonly ignored: Ignored | null } {
  const current = readings.filter(
    (r): r is Live => r.kind === 'reading' && isCurrent(r, now, zone),
  )
  const chosen = pick(current)

  if (chosen !== null) {
    const dropped = readings.filter((r) => !current.includes(r as Live))
    return {
      chosen,
      /**
       * A reading was usable *and* something was still thrown away — the
       * ordinary shape of 23 August, where `wE:p2` was frozen and two working
       * panes were fine. This is the case worth recording most, because the
       * run proceeds and the discard is the only reason it was right to.
       */
      ignored: dropped.length === 0 ? null : { readings: dropped, why: 'all-stale' },
    }
  }

  if (readings.length === 0) return { chosen: null, ignored: null }

  /**
   * Agents are working and not one pane's status line parses: Claude Code's
   * status bar has changed shape, or the five-hour window has just rolled and
   * no pane has painted the new one yet. `decide` raises the same fault for
   * both and its retries tell them apart (`RECOVERY` in `fault.ts`).
   */
  const why = readings.every(isUnparseable) ? 'unparseable' : 'all-stale'
  return { chosen: null, ignored: { readings, why } }
}

/**
 * **The highest figure a working pane has painted for the window running now.**
 *
 * A pane's figure is only as new as the last message that pane wrote, and its
 * reset face says which window the figure belongs to, not when it was painted.
 * So a pane that finished at 01:50 keeps painting 64% against a 4:20am reset for
 * as long as it stays open, and `isCurrent` passes it on every tick, because the
 * face is right. On 12 September that pane was the only one left at 03:13:27.
 * Eighteen seconds earlier a working pane had read 90%, `pick` fell back to the
 * 64, and the queue-empty prompt at 03:13:42 offered `(95 − 64) × $2.549` —
 * $79.02 of a window that held the run at its ceiling at 03:31.
 *
 * A window only fills until it resets, so what a working pane painted is a
 * floor under every later reading of the same window. This is that floor, and
 * `headroom` answers from it whenever the reading it chose is lower.
 *
 * **Only a working pane sets it.** An idle pane's face can belong to yesterday's
 * window and still resolve into today's — the reason `pick` prefers a working
 * pane at all — so letting one raise the floor would carry a frozen figure
 * forward until a reset that was never its own.
 *
 * `until` is the reset of the window the figure belongs to, and the floor ends
 * there: a figure from a window that has reset is no floor for the next one.
 */
export type WindowHigh = {
  readonly percent: Percent
  readonly until: Instant
  readonly from: PaneId
}

const standing = (high: WindowHigh | null, now: Instant): WindowHigh | null =>
  high !== null && isBefore(now, high.until) ? high : null

/** `reduce`'s fold for `window.read`: the floor, raised by any working pane above it. */
export function raiseHigh(
  high: WindowHigh | null,
  readings: readonly WindowReading[],
  at: Instant,
  zone: Zone,
): WindowHigh | null {
  let best = standing(high, at)
  for (const r of readings) {
    if (r.kind !== 'reading' || r.paneState !== 'working') continue
    if (!isCurrent(r, at, zone)) continue
    if (best !== null && r.percent <= best.percent) continue
    best = { percent: r.percent, until: resolveFace(r.resetFace, at, zone), from: r.source }
  }
  return best
}

/**
 * **How long a blank status bar after a reset is the roll, and not a new bar.**
 *
 * A pane paints no `5h` figure from the reset until its agent next speaks. On
 * 11 September the first pane spoke 43 seconds after the roll. On 14 September
 * the working pane was in a long command and the desk was idle, so none spoke
 * for 2 minutes 40 seconds. Across sixteen rolls in the run logs from 6 to 14
 * September, the longest blank bar lasted 2 minutes 45 seconds, and the rest
 * lasted 90 seconds or less. Five minutes covers the longest with room to spare.
 * The eight retries add 2 minutes after it, so a status bar that has really
 * changed shape at a roll escalates about 7 minutes after the reset.
 */
export const ROLL_GRACE: Duration = mins(5)

/**
 * `reduce`'s fold for `window.read`: the reset the chosen reading names, kept
 * through a read that chose nothing. That second half is the point — the reads
 * after a roll are the blank ones.
 */
export function recordReset(
  reset: Instant | null,
  readings: readonly WindowReading[],
  at: Instant,
  zone: Zone,
): Instant | null {
  const { chosen } = sift(readings, at, zone)
  return chosen === null ? reset : resolveFace(chosen.resetFace, at, zone)
}

/**
 * The window the run last read has reset, and the blank bar since is still the
 * roll. `decide` asks this before it calls a blank bar a changed one.
 *
 * `starts` is when each Claude row now running started. A pane paints the new
 * window only once a Claude agent speaks in it, so the grace runs from the
 * reset for a row that was running across it, and from its own start for a
 * row started after it — the earliest start, never earlier than the reset.
 * With no Claude row running nobody can paint, and the roll holds until one
 * starts.
 * A pane in another pool never paints a Claude `5h` segment, so a roll with
 * only such rows running raises no fault.
 */
export function justRolled(
  reset: Instant | null,
  now: Instant,
  starts: readonly Instant[],
): boolean {
  if (reset === null || isBefore(now, reset)) return false
  if (starts.length === 0) return true
  const first = Math.min(...starts)
  return since(now, first > reset ? instant(first) : reset) <= ROLL_GRACE
}

/**
 * **What a window no pane has painted yet is worth: all of it.**
 *
 * `decide` reads this in place of `unknown` while `justRolled` holds, so a roll
 * nobody speaks through is sized as the fresh window it is, and dispatch can
 * start the task whose pane will paint it. `until` is a whole window from now,
 * because a five-hour window opens on the first message sent in it and none
 * has been.
 */
export function freshWindow(
  from: PaneId,
  rate: CostPerPoint,
  now: Instant,
  ceiling: Percent = WINDOW_CEILING_PCT,
): Headroom {
  return {
    kind: 'room',
    dollars: atPoints(ceiling, rate),
    until: instant(now + WINDOW_LENGTH),
    from,
    afterReset: atPoints(ceiling, rate),
    toExhaustion: atPoints(percent(100), rate),
  }
}

/**
 * How far the window is spent: the reading `pick` chose, unless a working pane
 * already painted more of the same window. `from` and `until` travel with the
 * figure, so the pane a `Headroom` names is the pane its number came from.
 */
function spent(chosen: Live, high: WindowHigh | null, now: Instant, zone: Zone): WindowHigh {
  const floor = standing(high, now)
  if (floor !== null && floor.percent > chosen.percent) return floor
  return {
    percent: chosen.percent,
    until: resolveFace(chosen.resetFace, now, zone),
    from: chosen.source,
  }
}

/**
 * **The percent `headroom` chose, for the daemon to pair with a spend.**
 *
 * §5.8's calibration learns from `(windowPercent, dollarsSpent)` pairs, and the
 * percent in that pair has to be the one the arithmetic used — the highest
 * among working panes, with the stale ones already discarded. Reading it off a
 * pane instead would fit a rate against a figure nothing spent against.
 *
 * It takes the same `high` as `headroom`, for the same reason: without it the
 * pane left behind on 12 September would have been sampled at 64% right after
 * a sample at 90%, pairing a fallen window with a risen spend.
 *
 * `null` when nothing was current, which is not a sample. A run cannot say what
 * a point cost during a stretch where it could not say how many points there
 * were.
 */
export function chosenPercent(
  readings: readonly WindowReading[],
  now: Instant,
  zone: Zone,
  high: WindowHigh | null = null,
): Percent | null {
  const { chosen } = sift(readings, now, zone)
  return chosen === null ? null : spent(chosen, high, now, zone).percent
}

/** F-03 — what a reading cost, for the daemon to append beside `window.read`. */
export function ignoredBy(
  readings: readonly WindowReading[],
  now: Instant,
  zone: Zone,
): Ignored | null {
  return sift(readings, now, zone).ignored
}

/**
 * `high` is `RunState.windowHigh`, and every caller that holds a run passes it:
 * `decide` sizing what may start, the prompt printing what is left, and the
 * CLI. One figure, so a prompt cannot offer room the start decision would not.
 *
 * A floor does not turn `unknown` into an answer. With no current reading
 * nothing says the window is still the one the floor was read in, and §5.1's
 * *unknown proceeds* stays as deliberate as it was.
 */
export function headroom(
  readings: readonly WindowReading[],
  rate: CostPerPoint,
  now: Instant,
  zone: Zone,
  ceiling: Percent = WINDOW_CEILING_PCT,
  high: WindowHigh | null = null,
): Headroom {
  if (readings.length === 0) return { kind: 'unknown', why: 'no-panes' }

  const { chosen, ignored } = sift(readings, now, zone)
  if (chosen === null) return { kind: 'unknown', why: ignored?.why ?? 'all-stale' }

  const used = spent(chosen, high, now, zone)
  if (used.percent >= ceiling) return { kind: 'full', until: used.until, from: used.from }

  return {
    kind: 'room',
    dollars: atPoints(percent(ceiling - used.percent), rate),
    until: used.until,
    from: used.from,
    afterReset: atPoints(ceiling, rate),
    toExhaustion: atPoints(percent(100 - used.percent), rate),
  }
}
