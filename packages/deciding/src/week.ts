/**
 * §5.1's other window — the seven-day one, which the loop could not see.
 *
 * **It is not a string of five-hour windows.** His words, 1 September:
 *
 * > *"the thing that slowed us down this past week was the 7 day limit. We were
 * > hard optimizing around 5 hr limits, but a 7 day limit is not a string of
 * > maximum 5 hours. maxing 5 hr windows overnight plus noon runs and other
 * > work will exceed our cap. I hit 99% and throttled everything myself on Aug
 * > 30 around one am with the reset not coming until September 1 at 5 am."*
 *
 * Everything here is arithmetic over a configured cadence, and that is the
 * point of it being its own file. **The five-hour window is read off a pane and
 * the seven-day one is not.** `window.ts` resolves a clock face because the
 * pane paints one and it is the only freshness signal there is; nothing here
 * resolves a face, because the weekly figure is painted as a bare percentage
 * and its reset is a decision rather than a reading. Giving it a face would be
 * inventing evidence.
 */

import { keptAnswer } from './event-fold.js'
import type { RunState } from './event.js'
import type { Instant, Percent, Zone } from './primitives.js'
import { hours, percent, zone as makeZone } from './primitives.js'
import type { WeekReading } from './window.js'
import { instantOfWall, wallAt } from './window.js'

export const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const

export type Weekday = (typeof WEEKDAYS)[number]

/** When the seven-day window turns over. The daemon uses UTC and defaults to Tuesday at 09:00 UTC. */
export type WeekReset = {
  readonly day: Weekday
  /** `HH:MM`, read in the run's zone the way a lane's `until` is. */
  readonly at: string
}

/**
 * **Which consumer a run is, which is what its cap is about.**
 *
 * Not a property of the clock. A run's role is fixed when it claims, so a night
 * that crosses 08:00 does not turn into a day run halfway through.
 */
export type LaneRole = 'night' | 'day'

export type WeekPlan = {
  readonly resets: WeekReset
  /** Defaults to UTC. Existing plans without this field retain their run zone. */
  readonly resetZone?: Zone
  /**
   * His own hand work, per day. *"3% for my resume work stuff"* — and *"this 3%
   * per day doesn't include my professional work at all, as that is covered by
   * an enterprise plan"*, so nothing from his employer lands on this quota.
   *
   * It is not subtracted from anything. It is one of the two terms that define
   * **the night's floor**, which is the guarantee this whole model exists for.
   *
   * **Confirmed, and he calls it generous.** The 4% he read on day 1 covered a
   * full resume sweep and twenty application packets — two or three days of his
   * own follow-through rather than a load that repeats daily.
   */
  readonly humanReservePct: number
  /**
   * **What the noon lane may take of a day, and it is measured.**
   *
   * From `cost.measured` over 25–30 August: midnight ran 6 times for $691.12,
   * noon 5 times for $204.81. Noon is 23% of the two lanes' spend, and 23% of
   * the 11.29 left after his reserve is 2.60.
   *
   * Capping it is the point. Noon's queue is only what the night proposed, and
   * on 29 August it cost $80.64 — half a median night — out of a lane that runs
   * *before* the night and would otherwise leave it nothing.
   *
   * **Confirmed.** That one large run is what threw an earlier, higher estimate
   * off; the median is what keeps it from throwing this one.
   */
  readonly noonDailyPct: number
  /**
   * **When his day runs.** Out of the cap arithmetic entirely; it is here to
   * settle which consumer a lane is, by the hours it actually keeps. A lane
   * scheduled inside these hours runs ahead of the night and takes the noon
   * share; one scheduled outside them is the night.
   */
  readonly humanDay: { readonly from: string; readonly to: string }
  /**
   * **The last night may spend the whole window.** *"the day 7 night lane
   * should be able to utilize 100% of the 7 day."*
   *
   * `budget.windowCeilingPct` exists to leave room for the rest of a window,
   * and on the last night there is no rest of it. This is the only place that
   * ceiling can touch the weekly path at all, and with this on it does not.
   */
  readonly finalNightTakesAll: boolean
}

export const DEFAULT_WEEK_PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '09:00' },
  resetZone: makeZone('UTC'),
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

export const DAYS_IN_THE_WEEK = 7

/**
 * One day's share of the whole window. Seven of them is the whole week, which
 * is what makes the cumulative form hand the last day everything the earlier
 * ones did not take, with no special case written for it.
 */
export const DAILY_SHARE_PCT = 100 / DAYS_IN_THE_WEEK

const HHMM = /^(\d{1,2}):(\d{2})$/

const timeOf = (at: string): { hour: number; minute: number } => {
  const m = HHMM.exec(at.trim())
  if (m === null) return { hour: 0, minute: 0 }
  return { hour: Number(m[1]), minute: Number(m[2]) }
}

const weekdayIndexOf = (day: Weekday): number => WEEKDAYS.indexOf(day)

/**
 * **The most recent reset at or before `now`.**
 *
 * Walks back a wall day at a time rather than subtracting seven days of
 * milliseconds, because a week contains a daylight-saving change twice a year
 * and the reset stays at its configured wall time through it. The default plan
 * pins that time to UTC; legacy plans without `resetZone` use the run zone.
 * `instantOfWall` is the same function `resolveFace` uses, for the same reason.
 */
export function weekResetAt(now: Instant, plan: WeekPlan, zone: Zone): Instant {
  const resetZone = plan.resetZone ?? zone
  const here = wallAt(now, resetZone)
  const { hour, minute } = timeOf(plan.resets.at)
  const wanted = weekdayIndexOf(plan.resets.day)

  for (let back = 0; back <= DAYS_IN_THE_WEEK; back += 1) {
    const d = new Date(Date.UTC(here.year, here.month - 1, here.day - back))
    if (d.getUTCDay() !== wanted) continue

    const candidate = instantOfWall(
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate(),
      hour,
      minute,
      resetZone,
    )
    if (candidate <= now) return candidate
  }

  /**
   * Unreachable: eight consecutive wall days contain the reset weekday at least
   * once, and the earliest candidate is a week behind `now`. Returning `now`
   * rather than throwing keeps this total, the same way `resolveFace` stays
   * total across a spring-forward gap.
   */
  return now
}

/**
 * **Which day of the seven-day window an instant falls in, 1 through 7.**
 *
 * Arithmetic over an instant, and nothing more. It does not say *which* instant
 * a caller should hand it, and that is the whole of the correction below: a cap
 * asks for the instant the run began, a per-day signal asks for the clock.
 *
 * **The instant is named `at` and not `now` on purpose.** This function used to
 * be read as *the day it is*, and the comment here said a run that started on
 * day 2 gains day 3's headroom at 05:00, on the argument that the five-hour
 * reset works that way and each window pays the share falling in it. **That was
 * overruled on 2 September 2026:** *"you do not get access to that additional
 * cap space until you are inside the run that BEGINS within reset day 2."* The
 * old rule is dead, and it is worth knowing it is dead, because it ran the week
 * to 16% that day — the midnight lane runs 00:05 to 08:00 against a window that
 * resets at 05:00, so **every midnight run crosses a boundary**, and re-reading
 * the index on every tick handed it a second day's headroom in the middle of
 * the night it was already spending.
 *
 * `weekCapFor` is the caller that carries the ruling: it passes the run's own
 * start. `dayOver` still passes the clock, because it is a per-day feedback
 * signal and a day is a day.
 *
 * Boundaries are walked forward from the reset one wall day at a time, so a
 * clock change inside the week moves the boundary with the wall clock instead
 * of sliding it an hour.
 */
export function dayIndexOf(at: Instant, plan: WeekPlan, zone: Zone): number {
  const resetZone = plan.resetZone ?? zone
  const reset = weekResetAt(at, plan, zone)
  const w = wallAt(reset, resetZone)
  const { hour, minute } = timeOf(plan.resets.at)

  let index = 1
  for (let k = 1; k < DAYS_IN_THE_WEEK; k += 1) {
    const d = new Date(Date.UTC(w.year, w.month - 1, w.day + k))
    const boundary = instantOfWall(
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate(),
      hour,
      minute,
      resetZone,
    )
    if (boundary > at) break
    index = k + 1
  }
  return index
}

/**
 * **When the day `now` falls in began** — the reset hour on that day, not
 * midnight, because the seven-day window's days are 05:00 to 05:00.
 *
 * It is what makes a day's *own* spend a computable figure: the weekly percent
 * is cumulative, so a day's consumption is the current reading less the one
 * standing at this boundary.
 */
export function dayStartAt(now: Instant, plan: WeekPlan, zone: Zone): Instant {
  const resetZone = plan.resetZone ?? zone
  const reset = weekResetAt(now, plan, zone)
  const day = dayIndexOf(now, plan, zone)
  if (day === 1) return reset

  const w = wallAt(reset, resetZone)
  const { hour, minute } = timeOf(plan.resets.at)
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + (day - 1)))
  return instantOfWall(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    hour,
    minute,
    resetZone,
  )
}

/**
 * **Whether a wall time falls inside his day.**
 *
 * Kept for one job only: deciding which consumer a lane is, from the hours it
 * actually keeps. It is **not** part of the cap arithmetic — a run's cap does
 * not change when the clock crosses 22:00, because a run's role is settled when
 * it claims.
 */
export function withinHisDay(minutesOfDay: number, plan: WeekPlan): boolean {
  const from = timeOf(plan.humanDay.from)
  const to = timeOf(plan.humanDay.to)

  return minutesOfDay >= from.hour * 60 + from.minute && minutesOfDay < to.hour * 60 + to.minute
}

export const insideHisDay = (now: Instant, plan: WeekPlan, zone: Zone): boolean => {
  const w = wallAt(now, zone)
  return withinHisDay(w.hour * 60 + w.minute, plan)
}

/**
 * **Which consumer a lane is, from the hour it wakes.**
 *
 * A lane scheduled inside his day runs ahead of the night and takes the noon
 * share. One scheduled outside it is the night, which runs last.
 *
 * `null` — a lane with no single wakeup hour, such as a cron with `*` or a list
 * in its hour field — is read as a day lane. That is the conservative answer:
 * the small cap cannot starve the night, and the large one can.
 */
export const laneRoleForHour = (hour: number | null, plan: WeekPlan): LaneRole =>
  hour === null || withinHisDay(hour * 60, plan) ? 'day' : 'night'

/**
 * **The cumulative cap at day N, for the night.**
 *
 * Cumulative, never a per-day delta — *"the window should be checked against
 * what we can spend, not what the next days spend is"* — so a quiet Tuesday
 * banks headroom for Friday.
 *
 * ```
 * night cap(N) = N x 14.2857,  and 100 on day 7
 * ```
 *
 * **`role === 'day'` has no production caller, and that is not an oversight.**
 * The `N x 2.6` column is what a lane ahead of the night *may take of the week*,
 * and it was read for two months as what such a lane may *have spent* —
 * `overWeekCap` compared it against the cumulative weekly figure, so on day 2 it
 * was 5.2 against 17 and every row was refused. **Overruled on 2 September
 * 2026**, on his own correction: a day lane's real cap is a budget above the
 * figure standing when it started, and `weekCapFor` is where that lives now.
 *
 * So the branch is **test-only**. The first draft of this comment said it
 * survives as the term in `nightFloorPct`; that was wrong, and it is corrected
 * here rather than quietly deleted. `nightFloorPct` calls nothing — it inlines
 * `DAILY_SHARE_PCT - humanReservePct - noonDailyPct`. What the branch is still
 * good for is stating that quantity a second way, so `week.test.ts` can hold the
 * night's floor as a property against arithmetic written twice rather than once.
 * Nothing refuses a row on it.
 *
 * **N is the day the run began in, not the day it is.** See `dayIndexOf`.
 *
 * **The night has no share of its own and needs none.** It runs last — his day
 * is 08:00 to 22:00, the noon lane wakes at 12:05, and the night is 00:05 to
 * 08:00 — so everything he and the noon lane declined to spend is already the
 * night's. This is also where *"his reserve expires at the end of his day"*
 * lives now: said once, as the night inheriting the remainder, instead of twice
 * as a subtraction that has to be added back.
 *
 * **Only the two consumers ahead of the night are capped, and that is the whole
 * point.** A residual allowance starves whoever is last in line:
 *
 * > *"I wouldn't want the noon lane to run up the full 11 percent, then I use
 * > my own amount to do some job applications, and then the night lane (the
 * > bigger lane) can't run anything at all that night. Then the noon lane comes
 * > again, and repeat."*
 *
 * `nightFloorPct` is the guarantee that falls out of it, and `week.test.ts`
 * holds it as a property rather than as a claim.
 */
export function weekCapPct(
  dayIndex: number,
  plan: WeekPlan,
  role: LaneRole,
  /**
   * `budget.windowCeilingPct`, and it is read **only** when
   * `finalNightTakesAll` is off — the single place the five-hour window's
   * ceiling can touch the weekly path. On the last night there is no rest of
   * the window to hold room back for.
   */
  ceiling: Percent,
): Percent {
  const day = Math.min(Math.max(dayIndex, 1), DAYS_IN_THE_WEEK)

  if (role === 'day') return percent(day * plan.noonDailyPct)
  if (day < DAYS_IN_THE_WEEK) return percent(day * DAILY_SHARE_PCT)

  return percent(plan.finalNightTakesAll ? 100 : ceiling)
}

/**
 * **What the night still has after everything ahead of it has taken its
 * maximum**, cumulative at day N.
 *
 * ```
 * floor(N) = N x (14.2857 - 3.00 - 2.60) = N x 8.69
 * ```
 *
 * Derived rather than stored, so it cannot drift from the caps it is the
 * remainder of. It is not a cap and nothing reads it to refuse anything — it is
 * the promise the split is making, and the property test is what holds the
 * split to it.
 */
export const nightFloorPct = (dayIndex: number, plan: WeekPlan): number => {
  const day = Math.min(Math.max(dayIndex, 1), DAYS_IN_THE_WEEK)
  return day * (DAILY_SHARE_PCT - plan.humanReservePct - plan.noonDailyPct)
}

/**
 * **What a fall in the seven-day figure was, once something can tell the cases
 * apart.**
 *
 * `weekFigureFell` answered this with a boolean, and the boolean was right for
 * the instrument it was written against. His ruling stands and most of what it
 * bought stands with it:
 *
 * > *"7 day does not fall, something was incorrect."*
 *
 * At 14:46 on 1 September a pane freshly resumed after five idle hours painted
 * `7d 0%` while the week really stood at 3 — and a 0 recorded as a measurement
 * is worse than no measurement, because everything downstream treats it as
 * room. Three of five samples that day were bad the same way. A scrape carries
 * a bare percentage and nothing else, so **every fall a scrape can show is a
 * pane that has not painted yet**, and refusing all of them was the only
 * answer available.
 *
 * **What changed is the instrument, not the ruling.** A status payload carries
 * the weekly figure *and* the window's reset as an epoch, and it says whether
 * the pane that wrote it is live. That is enough to tell two different things
 * apart, where a scrape could only see one:
 *
 * - **a pane that has not painted yet** — one instrument low while the rest of
 *   the machine is not, or one instrument low with nothing to corroborate it;
 * - **the window reissued in place** — two or more *live* panes painting the
 *   lower figure at the same tick, with the reset instant unmoved.
 *
 * The second is what his 4 September ruling assumed when he said *"we treat
 * this as day four and we can spend up the usage"*: the window was reissued
 * and the headroom is real. The first is still a defect and is still refused.
 *
 * `agreeing` is **how many live readings this tick painted the lower figure
 * within two points**, and it arrives as an argument because nothing in this
 * package reads a payload. A caller with only a scrape passes 0, which is the
 * honest count — a scrape cannot establish agreement — and gets exactly the
 * old behavior back.
 *
 * **A single-pane fall stays rejected.** `agreeing >= 2` is the whole of the
 * protection the boolean bought, kept: one instrument can be wrong on its own,
 * and it was.
 *
 * **The one legitimate fall is still the weekly reset**, which is why this
 * needs the cadence, and it is checked before the reissue: a fall across the
 * roll is the window genuinely starting again and needs no corroboration.
 */
export type WeekFall =
  /** Up, or the first figure anything read — there is nothing to have fallen from. */
  | 'rose'
  /** The same figure again. Not a fall, and not news. */
  | 'held'
  /** The configured cadence rolled between the two readings. The window is new. */
  | 'reset'
  /** Live panes agree on the lower figure and the reset has not moved. Headroom. */
  | 'reissued'
  /** A pane that has not painted yet. The `week.read_rejected` case, unchanged. */
  | 'unpainted'

/**
 * The two readings this compares. `resetAt` is what an *instrument* said, not
 * what `weekResetAt` computes from the cadence — see `WindowReading.weekResetAt`
 * for why the two names sit beside each other. Optional, and absent means the
 * same as `null`: nobody read one, which is all a scrape can honestly say.
 */
type WeekFigure = {
  readonly percent: Percent
  readonly readAt: Instant
  readonly resetAt?: Instant | null
}

/**
 * **How many live readings have to agree before a fall is a reissue.**
 *
 * Two, and not one, because one instrument painting `7d 0%` on its own is the
 * exact defect of 1 September. Not three, because on 4 September four live
 * panes agreed and three idle ones did not, and demanding a majority of every
 * pane on the machine would have refused the reading he ruled on.
 */
export const PANES_THAT_CONFIRM_A_REISSUE = 2

export function classifyWeekFall(
  previous: WeekFigure | null,
  next: WeekFigure,
  plan: WeekPlan,
  zone: Zone,
  /** Live readings this tick painting the lower figure within two points. */
  agreeing: number,
): WeekFall {
  if (previous === null) return 'rose'
  if (next.percent > previous.percent) return 'rose'
  if (next.percent === previous.percent) return 'held'

  /** A reset between the two readings explains the fall on its own. */
  const priorObservedReset = previous.resetAt
  if (priorObservedReset !== null && priorObservedReset !== undefined && previous.readAt < priorObservedReset && priorObservedReset <= next.readAt) {
    return 'reset'
  }
  if (previous.readAt < weekResetAt(next.readAt, plan, zone)) return 'reset'

  /**
   * Two nulls are equal, and that is the item's own wording. A scrape states
   * no reset at either end, so *unmoved* is all that can be said about it —
   * and with `agreeing` at 0 a scrape never reaches this line anyway.
   */
  const resetHeld = (previous.resetAt ?? null) === (next.resetAt ?? null)

  return agreeing >= PANES_THAT_CONFIRM_A_REISSUE && resetHeld ? 'reissued' : 'unpainted'
}

/**
 * **The next reset the configured cadence implies, strictly after `now`.**
 *
 * A week further on than `weekResetAt`, walked a wall day at a time for the
 * same reason that one walks backwards: a week contains a daylight-saving
 * change twice a year and the reset stays at its configured time zone through it.
 *
 * It exists because a payload states its reset as the *next* one, so that is
 * the figure the cadence has to be compared against.
 */
export function nextWeekResetAt(now: Instant, plan: WeekPlan, zone: Zone): Instant {
  const resetZone = plan.resetZone ?? zone
  const w = wallAt(weekResetAt(now, plan, zone), resetZone)
  const { hour, minute } = timeOf(plan.resets.at)
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + DAYS_IN_THE_WEEK))
  return instantOfWall(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    hour,
    minute,
    resetZone,
  )
}

/**
 * **How far the observed reset may sit from the configured one before it is
 * worth saying so.** An hour, which is a clock change and a lenient rounding
 * and nothing that matters.
 */
export const RESET_DISAGREEMENT = hours(1)

/**
 * **The payload wins, and a signal says so.**
 *
 * `budget.week.resets` is his decision and the day index counts from it, so a
 * reset the instrument states does not move the arithmetic. But an account
 * whose window really did roll to a different day would show up here first and
 * nowhere else, and the old shape had no way to say it at all — the scrape
 * carries no reset, so the two could never disagree.
 *
 * `null` is *nothing to report*: either no instrument stated a reset, or it
 * states one the cadence already agrees with. A caller that gets a pair back
 * appends `week.reset_moved`, which folds to nothing.
 */
export function resetDisagreement(
  observed: Instant | null,
  now: Instant,
  plan: WeekPlan,
  zone: Zone,
): { readonly configured: Instant; readonly observed: Instant } | null {
  if (observed === null) return null

  const configured = nextWeekResetAt(now, plan, zone)
  if (Math.abs(observed - configured) <= RESET_DISAGREEMENT) return null

  return { configured, observed }
}

/**
 * **The cap this run is held to — fixed at the moment the run began.**
 *
 * This replaced `weekCapAt(now, …)`, which read the day index off the clock on
 * every tick and whose comment said the cap *"is evaluated at the moment the
 * decision is made"* and moves under a run at 05:00. **Overruled 2 September
 * 2026:** *"you do not get access to that additional cap space until you are
 * inside the run that BEGINS within reset day 2."* A run keeps the usage day it
 * began in. A night claimed at 00:05 on day 1 is held to day 1's cap at 05:30
 * and at 07:59, and the extra share belongs to the run that starts after it.
 * The old rule cost 16% of a week in one night, and it is worth knowing it is
 * dead wherever it is met again.
 *
 * Two caps, because there are two kinds of consumer:
 *
 * - **The night** is bounded by the window itself, cumulative at the day it
 *   started in — `weekCapPct`, exactly as before.
 * - **A lane running ahead of the night** is bounded by a *budget above the
 *   figure standing when it started*: `weekAtStart.percent + noonDailyPct`. Not
 *   a share of the cumulative week. The share form compared 5.2 against a week
 *   at 17 on day 2 and refused every row, so the lane could start nothing after
 *   the first morning of any week.
 *
 * `null` is **no cap to be over**, and it is the honest reading of a missing
 * fact rather than a refusal — the same rule `overWeekCap` already applies to
 * an unread weekly figure. A day lane reaches it when nothing read a weekly
 * figure between the run starting and now, so there is no floor to budget from.
 * Inventing one would refuse work on a number nobody measured.
 *
 * `now` is read for one thing only: a run that has not started yet has no start
 * to anchor to, and the day it is is the best answer available. Once
 * `startedAt` is set, `now` stops mattering.
 */
export function weekCapFor(state: RunState, now: Instant): Percent | null {
  const day = dayIndexOf(state.startedAt ?? now, state.weekPlan, state.zone)

  if (state.weekRole === 'night') {
    return weekCapPct(day, state.weekPlan, 'night', state.ceiling)
  }

  const start = state.weekAtStart
  if (start === null) return null

  /**
   * Clamped because `percent` throws above 100 and `decide` must be total: a
   * lane that starts with the week at 99 has a budget the window cannot hold,
   * and the window itself is the answer there.
   */
  return percent(Math.min(100, start.percent + state.weekPlan.noonDailyPct))
}

/**
 * **The roll a run has already crossed, or `null` while it still holds the
 * window it began in.**
 *
 * The **first** roll after the start rather than the most recent one before
 * `now`, so a run that somehow outlived two of them still names the roll that
 * closed its own window. Nothing schedules a run that long; the arithmetic
 * answers anyway.
 *
 * It is one line and it is here rather than at its two callers for the reason
 * the contract's first rule gives. `weekForRun` asks it to choose a reading and
 * `positronic week` asks it to say that the figure it was handed may be
 * from the wrong seven days — the same question, and a second copy of it would
 * be the defect that command exists to remove.
 */
export function rollCrossedBy(
  started: Instant,
  now: Instant,
  plan: WeekPlan,
  zone: Zone,
): Instant | null {
  const roll = nextWeekResetAt(started, plan, zone)
  return roll <= now ? roll : null
}

/**
 * **The weekly figure that belongs to the window this run began in.**
 *
 * `weekCapFor` anchors the cap on the instant the run began. This anchors the
 * *reading* that cap is compared against, and until 9 September 2026 nothing
 * did. The two are only a comparison while they name the same seven days.
 *
 * At 06:42 on Tuesday 8 September a queue-empty prompt told a run claimed at
 * 17:30 the day before that *"the week reads 0% against a cap of 100% for this
 * run"*, and in the same breath to find work worth doing rather than end the
 * night at midnight. The run's own window was spent to 95%. The 05:00 roll had
 * happened two hours earlier and the panes were painting the window after it,
 * so one sentence carried a cap from one week and a figure from the next and
 * argued against itself. Only a person doing the arithmetic catches that.
 * Reading the hinge as an unlock is the belief that cost two points on
 * 2 September; here it would have read as ninety-five.
 *
 * So a run that began before the roll keeps the figure its own window last
 * stood at, and the roll is named, so the prompt can say out loud that the live
 * reading is not this run's to spend.
 *
 * **`reading` is a reading and never a computation.** It is the newest figure
 * taken inside the run's own window, or `null` when nothing painted one there —
 * *"a missing figure is not a figure of zero"*, and a window does not acquire a
 * zero merely because the next one has one.
 *
 * The roll taken is `rollCrossedBy`'s, which is the **first** roll the run
 * crossed rather than the most recent one.
 *
 * **A reading taken before `run.started` counts here, and deliberately does not
 * count for `weekAtStart`.** That field is the floor a day lane budgets above,
 * so it has to be the figure the run *began against*. This is the best figure
 * anything holds for a stretch of seven days, and a reading taken while the run
 * was only claimed is a reading of the same seven days.
 *
 * Nothing here refuses a row or moves a cap. It changes which figure a sentence
 * states, which is the whole of it.
 */
export type WeekForRun = {
  /** The figure for this run's own seven-day window. `null` if nothing painted one. */
  readonly reading: WeekReading | null
  /** The roll this run began before, or `null` when the run holds the live window. */
  readonly rolledAt: Instant | null
  /** The newest figure painted after that roll — the next run's, and not this one's. */
  readonly after: WeekReading | null
}

export function weekForRun(state: RunState, now: Instant): WeekForRun {
  const started = state.startedAt

  /** No start to anchor to, so the live figure is the only answer there is. */
  if (started === null) return { reading: state.week, rolledAt: null, after: null }

  const rolledAt = rollCrossedBy(started, now, state.weekPlan, state.zone)
  if (rolledAt === null) return { reading: state.week, rolledAt: null, after: null }

  const opened = weekResetAt(started, state.weekPlan, state.zone)
  return { ...readsAround(state.weekReads, opened, rolledAt), rolledAt }
}

/** The last reading of the window that opened at `opened`, and the last one after it rolled. */
const readsAround = keptAnswer((reads: readonly WeekReading[], opened, rolledAt) => {
  let reading: WeekReading | null = null
  let after: WeekReading | null = null
  for (const read of reads) {
    if (read.readAt >= opened! && read.readAt < rolledAt!) reading = read
    if (read.readAt >= rolledAt!) after = read
  }
  return { reading, after }
})

/**
 * **What is still to spend before the cap, in points of the seven-day window.**
 *
 * A subtraction, and it lives here rather than at its caller for the reason the
 * contract's first rule gives: the agent repo plans its queue against this
 * figure and asks for it, and a figure worked out on the far side of the seam
 * is a second implementation of the same rule. There is one, and it is this.
 *
 * **It goes negative and is not clamped.** A run past its cap is over by an
 * amount, and how far over is the fact worth having — `overWeekCap` refuses on
 * the comparison and says nothing about the distance. Clamped at zero, a run
 * four points over would read exactly like one sitting on the cap.
 *
 * `null` in either term is `null` out. No cap to be under, or no figure to be
 * under it, and neither of those is a headroom of zero.
 */
export const weekHeadroomPct = (cap: Percent | null, week: Percent | null): number | null =>
  cap === null || week === null ? null : cap - week
