/**
 * Row 4 — the seven-day cap, and what passing it does.
 *
 * *"If I don't say override, the run stops refilling."* Not a kill, not an
 * escalation, not a fault. Running tasks finish and the run ends cleanly on
 * what is in flight. An escalation at three in the morning about a cap that
 * will not clear for four days is worse than the silence it replaces.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Origin, Task } from '../src/queue.js'
import type { WeekPlan } from '../src/week.js'
import { DAILY_SHARE_PCT, dayIndexOf, weekCapFor } from '../src/week.js'
import type { WindowReading } from '../src/window.js'

const ZONE = zone('America/New_York')

const WEEK: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/**
 * Wednesday 2 September 2026, 06:00 in New York — day 2 of the window, and
 * **outside his day**, which is when the midnight lane runs. Day 2's cap here
 * is two whole shares, 28.57%.
 */
const NOW: Instant = instant(Date.UTC(2026, 8, 2, 10, 0))
const DEADLINE: Instant = instant(Date.UTC(2026, 8, 2, 20, 0))

/** 05:30 in New York the same morning — half an hour into day 2, before `NOW`. */
const STARTED: Instant = instant(Date.UTC(2026, 8, 2, 9, 30))

const SEED: RunSeed = {
  zone: ZONE,
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  week: WEEK,
}

const PANE = paneId('wG:p1')

const readingAt = (spent: number, readAt: Instant): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt,
  source: PANE,
  paneState: 'working',
})

const reading = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

const task = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
})

const week = (percentSpent: number, readAt: Instant = NOW) => ({
  percent: percent(percentSpent),
  from: PANE,
  readAt,
  resetAt: null,
})

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  queue: [task('alpha')],
  readings: [reading(20)],
  ...over,
})

const startsIn = (state: RunState): readonly string[] =>
  decide(state, NOW)
    .commands.filter((c) => c.kind === 'start-task')
    .map((c) => String(c.task))

const refusalsIn = (state: RunState) =>
  decide(state, NOW).events.flatMap((e) => (e.kind === 'run.no_room' ? [e] : []))

describe('a run under the cumulative cap', () => {
  it('starts its work as it always did', () => {
    expect(startsIn(run({ week: week(11) }))).toEqual(['alpha'])
  })

  it('starts its work when nothing has read a weekly figure at all', () => {
    expect(startsIn(run({ week: null }))).toEqual(['alpha'])
  })

  it('starts its work right up to the cap', () => {
    expect(startsIn(run({ week: week(28) }))).toEqual(['alpha'])
  })
})

/**
 * **The correction that matters: the noon lane cannot starve the night.**
 *
 * > *"I wouldn't want the noon lane to run up the full 11 percent, then I use
 * > my own amount to do some job applications, and then the night lane (the
 * > bigger lane) can't run anything at all that night. Then the noon lane comes
 * > again, and repeat."*
 *
 * The night runs last, so a residual allowance starves it. Only the consumers
 * ahead of it are capped. Six per cent of the week on day two tells the two
 * apart: the day lane started with the week at 3, so its budget ran out at 5.6,
 * and the night's 28.57 is a long way off.
 */
describe('the same week figure, for the night and for the lane ahead of it', () => {
  const asRole = (role: 'night' | 'day', percentSpent: number): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: role }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [reading(20)],
        startedAt: STARTED,
        weekAtStart: week(3, STARTED),
        week: week(percentSpent),
      },
      NOW,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('stops the lane that runs ahead of the night', () => {
    expect(asRole('day', 6)).toEqual([])
  })

  it('leaves the night running on the very same figure', () => {
    expect(asRole('night', 6)).toEqual(['alpha'])
  })

  /**
   * The night's cap is the window itself, with nothing subtracted. The model
   * this replaced held back a reserve from every elapsed day and put day three
   * at 33.86, where three whole shares is 42.86.
   */
  it('gives the night the whole cumulative share, with nothing held back', () => {
    expect(asRole('night', 35)).toEqual([])
    const dayThree = instant(Date.UTC(2026, 8, 3, 10, 0))
    expect(
      decide(
        {
          ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
          phase: 'dispatching',
          queue: [task('alpha')],
          readings: [readingAt(20, dayThree)],
          week: week(35, dayThree),
          deadline: instant(dayThree + 8 * 3_600_000),
        },
        dayThree,
      ).commands.filter((c) => c.kind === 'start-task').length,
    ).toBe(1)
  })

  /** Day seven's night takes the whole window, not the five-hour ceiling's 95. */
  it('lets the last night spend past ninety-five', () => {
    const lastNight = instant(Date.UTC(2026, 7, 31, 23 + 4, 0))
    expect(
      decide(
        {
          ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
          phase: 'dispatching',
          queue: [task('alpha')],
          readings: [readingAt(20, lastNight)],
          week: week(96, lastNight),
          deadline: instant(lastNight + 8 * 3_600_000),
        },
        lastNight,
      ).commands.filter((c) => c.kind === 'start-task').length,
    ).toBe(1)
  })
})

describe('a run that has reached the cumulative cap', () => {
  const capped = run({ week: week(30) })

  it('starts nothing more', () => {
    expect(startsIn(capped)).toEqual([])
  })

  it('says the cap is why, rather than reporting a money refusal', () => {
    expect(refusalsIn(capped)[0]?.why).toBe('week-cap-reached')
  })

  it('is not a fault', () => {
    expect(decide(capped, NOW).events.some((e) => e.kind === 'fault.raised')).toBe(false)
  })

  it('is not an escalation', () => {
    expect(decide(capped, NOW).events.some((e) => e.kind === 'fault.escalated')).toBe(false)
  })

  /** There is no stop command in the core at all; `abandon` is the nearest thing. */
  it('leaves a running task alone, because what is in flight finishes', () => {
    const withOne = run({
      week: week(30),
      queue: [task('alpha'), task('bravo')],
      running: [{ task: task('alpha'), pane: PANE, since: instant(NOW - 600_000) }],
    })
    expect(decide(withOne, NOW).commands.map((c) => c.kind)).not.toContain('abandon')
  })

  it('refuses only the task it could have started', () => {
    const withOne = run({
      week: week(30),
      queue: [task('alpha'), task('bravo')],
      running: [{ task: task('alpha'), pane: PANE, since: instant(NOW - 600_000) }],
    })
    expect(refusalsIn(withOne).map((e) => String(e.task))).toEqual(['bravo'])
  })
})

describe('refilling against the cap', () => {
  const emptied = (percentSpent: number | null): RunState =>
    run({
      phase: 'armed',
      queue: [],
      week: percentSpent === null ? null : week(percentSpent),
    })

  it('asks for more work while there is room in the week', () => {
    expect(decide(emptied(11), NOW).commands.some((c) => c.kind === 'wake')).toBe(true)
  })

  it('stops asking for more once the cap is reached', () => {
    expect(decide(emptied(30), NOW).commands.some((c) => c.kind === 'wake')).toBe(false)
  })

  /** Not a kill: the run ends the way an unfilled lane ends. */
  it('ends the run rather than holding it open', () => {
    expect(decide(emptied(30), NOW).phase).toBe('reporting')
  })
})

describe('a weekly figure from a week that has already reset', () => {
  /** Read on the Monday, before Tuesday's reset. It is last week's number. */
  const lastWeek = instant(Date.UTC(2026, 8, 1, 3, 0))

  it('is not spent against, because the window it measured is gone', () => {
    expect(startsIn(run({ week: week(90, lastWeek) }))).toEqual(['alpha'])
  })
})

/**
 * **The day the run is in, which is the day it began in.**
 *
 * This block used to assert the opposite — *"gains day three's cap at the reset
 * hour, mid-run"* — on the argument that each window pays the share falling in
 * it. **Overruled 2 September 2026:** *"you do not get access to that additional
 * cap space until you are inside the run that BEGINS within reset day 2."* The
 * belief cost 16% of a week in one night.
 *
 * The midnight lane wakes at 00:05 and the window rolls at 05:00, so **every
 * midnight run crosses a boundary**. A night claimed at 00:05 on day 1 is a day
 * 1 run at 05:30 and still a day 1 run at 07:59.
 */
describe('the day the run began in', () => {
  /** Five past midnight on the Thursday — still day 2, since the boundary is 05:00. */
  const CLAIMED = instant(Date.UTC(2026, 8, 3, 4, 5))
  const beforeTheBoundary = instant(Date.UTC(2026, 8, 3, 8, 0))
  const afterTheBoundary = instant(Date.UTC(2026, 8, 3, 10, 0))

  /** A cutoff well past both, so the deadline is not what answers this. */
  const CUTOFF = instant(Date.UTC(2026, 8, 3, 20, 0))

  const at = (
    now: Instant,
    percentSpent: number,
    startedAt: Instant | null,
  ): readonly string[] =>
    decide(
      run({
        week: week(percentSpent, now),
        readings: [reading(20)],
        deadline: CUTOFF,
        startedAt,
      }),
      now,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('holds day two’s cap until the reset hour', () => {
    expect(at(beforeTheBoundary, 35, CLAIMED)).toEqual([])
  })

  it('does not gain day three’s cap at the reset hour, mid-run', () => {
    expect(at(afterTheBoundary, 35, CLAIMED)).toEqual([])
  })

  /**
   * The headroom is real — it belongs to the run that *starts* inside day 3.
   * Same clock, same figure, a run that began after the boundary.
   */
  it('is day three’s cap for the run that begins inside day three', () => {
    expect(at(afterTheBoundary, 35, afterTheBoundary)).toEqual(['alpha'])
  })

  /**
   * A run that has not started has no start to anchor to, so the clock is the
   * best answer available. It is also the only reading `now` still gets.
   */
  it('reads the clock while there is no run to anchor to', () => {
    expect(at(afterTheBoundary, 35, null)).toEqual(['alpha'])
  })
})

/**
 * **His correction of 2 September 2026, at the two instants that show it.**
 *
 * A night claimed at 00:05 on day 1 of the window. Day 1's cap is one whole
 * share, 14.2857; day 2's is two. The week reads 14.29 — a hair over day 1 and
 * a long way under day 2 — so the only thing that can move the answer is which
 * day the run is counted as being in.
 */
describe('a night claimed at five past midnight on day one', () => {
  /** Tuesday 1 September 2026 05:00 in New York opens the window. */
  const CLAIMED = instant(Date.UTC(2026, 8, 2, 4, 5))
  const halfPastFive = instant(Date.UTC(2026, 8, 2, 9, 30))
  const justBeforeEight = instant(Date.UTC(2026, 8, 2, 11, 59))
  const CUTOFF = instant(Date.UTC(2026, 8, 2, 12, 0))

  const atFourteenTwentyNine = (now: Instant): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, now)],
        deadline: CUTOFF,
        startedAt: CLAIMED,
        week: week(14.29, now),
      },
      now,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('is refused at half past five, half an hour after the window rolled', () => {
    expect(atFourteenTwentyNine(halfPastFive)).toEqual([])
  })

  it('is still refused a minute before eight, near the end of its own lane', () => {
    expect(atFourteenTwentyNine(justBeforeEight)).toEqual([])
  })
})

/**
 * **A day lane's cap is a budget, not a share of the cumulative week.**
 *
 * The share form put day 2's 5.2 against a week at 17 and refused every row —
 * 320 `week-cap-reached` events in one run, and the lane could start nothing
 * after the first morning of any week. A lane that starts at 17 may spend
 * `noonDailyPct` above it, so its cap is 19.6.
 */
describe('a day lane that started when the week stood at seventeen', () => {
  const startedAt = instant(Date.UTC(2026, 8, 2, 16, 5))
  const CUTOFF = instant(Date.UTC(2026, 8, 2, 22, 0))

  const spending = (percentSpent: number, now: Instant = startedAt): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, now)],
        deadline: CUTOFF,
        startedAt,
        weekAtStart: week(17, startedAt),
        week: week(percentSpent, now),
      },
      now,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('starts its first row, where a share of the week refused every one', () => {
    expect(spending(17)).toEqual(['alpha'])
  })

  it('is still running a point and a half in', () => {
    expect(spending(18.5)).toEqual(['alpha'])
  })

  it('is refused at 19.6, which is its own share above where it began', () => {
    expect(spending(19.6)).toEqual([])
  })

  it('says the cap is why', () => {
    const refusals = decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, startedAt)],
        deadline: CUTOFF,
        startedAt,
        weekAtStart: week(17, startedAt),
        week: week(19.6, startedAt),
      },
      startedAt,
    ).events.flatMap((e) => (e.kind === 'run.no_room' ? [e] : []))
    expect(refusals[0]?.why).toBe('week-cap-reached')
  })
})

/**
 * **No reading since it started is not a refusal.** There is no floor to budget
 * above, and a cap invented out of nothing refuses work on a number nobody
 * measured — the same rule an unread weekly figure already gets.
 */
describe('a day lane with no reading before its first start', () => {
  const startedAt = instant(Date.UTC(2026, 8, 2, 16, 5))

  it('starts its work, however high the week stands', () => {
    expect(
      decide(
        {
          ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
          phase: 'dispatching',
          queue: [task('alpha')],
          readings: [readingAt(20, startedAt)],
          deadline: instant(Date.UTC(2026, 8, 2, 22, 0)),
          startedAt,
          weekAtStart: null,
          week: week(40, startedAt),
        },
        startedAt,
      )
        .commands.filter((c) => c.kind === 'start-task')
        .map((c) => String(c.task)),
    ).toEqual(['alpha'])
  })
})

/** Fixtures for the blocks below, built fresh for each. */
const figureBeganAgainst = () => {
  const claimedAt = instant(Date.UTC(2026, 8, 2, 16, 0))
  const startedAt = instant(Date.UTC(2026, 8, 2, 16, 5))

  const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }

  const readAt = (at: Instant, spent: number): Event => ({
    id: eventId(`e-read-${String(spent)}`),
    at,
    kind: 'week.read',
    percent: percent(spent),
    from: PANE,
  })

  const started: Event = {
    id: eventId('e-started'),
    at: startedAt,
    origin: ORIGIN,
    causedBy: null,
    kind: 'run.started',
  }

  const ended: Event = {
    id: eventId('e-ended'),
    at: instant(Date.UTC(2026, 8, 2, 20, 0)),
    origin: ORIGIN,
    causedBy: null,
    kind: 'run.ended',
    outcome: 'finished',
  }

  const fold = (events: readonly Event[]): RunState =>
    events.reduce<RunState>((s, e) => reduce(s, e), EMPTY_RUN_STATE(SEED))

  return { claimedAt, startedAt, ORIGIN, readAt, started, ended, fold }
}

/**
 * **`weekAtStart` is written once and never moved.** The first reading at or
 * after `run.started` is the figure the run began against; a reading taken while
 * it was only claimed is not, and one an hour later is not either.
 */
describe('the figure a run began against', () => {
  const { claimedAt, startedAt, readAt, started, ended, fold } = figureBeganAgainst()

  it('is nothing before the run has started', () => {
    expect(fold([readAt(claimedAt, 11)]).weekAtStart).toBe(null)
  })

  it('ignores a reading taken while the run was only claimed', () => {
    const state = fold([readAt(claimedAt, 11), started, readAt(startedAt, 17)])
    expect(state.weekAtStart?.percent).toBe(17)
  })

  it('does not move for a later reading', () => {
    const later = instant(Date.UTC(2026, 8, 2, 18, 0))
    const state = fold([started, readAt(startedAt, 17), readAt(later, 19)])
    expect(state.weekAtStart?.percent).toBe(17)
    expect(state.week?.percent).toBe(19)
  })

  it('is cleared with the run, so the next one measures from its own start', () => {
    const state = fold([started, readAt(startedAt, 17), ended])
    expect(state.weekAtStart).toBe(null)
  })
})

describe('the figure a run began against', () => {
  const { startedAt, ORIGIN, readAt, started, ended, fold } = figureBeganAgainst()

  /**
   * **A second run in one log is uncapped until the figure next moves, and that
   * is recorded here rather than fixed.**
   *
   * `run.ended` clears `weekAtStart` and deliberately does not clear `week`, and
   * the daemon appends `week.read` only when the percent *changes*. So a second
   * run that starts while the figure is standing still gets no `week.read`, has
   * no `weekAtStart`, and a day lane in that state is not refused — and when the
   * figure does move, the run anchors to the figure it moved *to*, which is
   * already past where the run began.
   *
   * Seeding `weekAtStart` from `state.week` on `run.started` would close it, and
   * it was not done: the rule is *the first accepted `week.read` at or after
   * `run.started`* and nothing else, and the live layout is one log per run
   * (`var/runs/<date>-<lane>/log.jsonl`), so the window is a single tick in
   * production. Pinned so a successor design has a fact to change.
   */
  const secondStart: Event = {
    id: eventId('e-started-2'),
    at: instant(Date.UTC(2026, 8, 2, 21, 0)),
    origin: ORIGIN,
    causedBy: null,
    kind: 'run.started',
  }

  it('is nothing for a second run while the figure has not moved', () => {
    const state = fold([started, readAt(startedAt, 17), ended, secondStart])
    expect(state.weekAtStart).toBe(null)
    expect(state.week?.percent).toBe(17)
  })

  /**
   * The two fields above, put through `decide`. Built explicitly rather than
   * folded, because a folded state with no `run.claimed` reads as a run that
   * started without claiming and sends the daemon to `Recovering` — an artifact
   * of the fixture and not of the cap.
   */
  it('leaves a day lane in that state uncapped, which is the cost of it', () => {
    expect(
      decide(
        {
          ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
          phase: 'dispatching',
          queue: [task('alpha')],
          readings: [readingAt(20, secondStart.at)],
          deadline: instant(Date.UTC(2026, 8, 3, 4, 0)),
          startedAt: secondStart.at,
          weekAtStart: null,
          week: week(17, secondStart.at),
        },
        secondStart.at,
      )
        .commands.filter((c) => c.kind === 'start-task')
        .map((c) => String(c.task)),
    ).toEqual(['alpha'])
  })

  it('anchors the second run to the figure the next reading moved to', () => {
    const moved = instant(Date.UTC(2026, 8, 2, 22, 0))
    const state = fold([started, readAt(startedAt, 17), ended, secondStart, readAt(moved, 25)])
    expect(state.weekAtStart?.percent).toBe(25)
  })
})

/**
 * **The clamp is load-bearing, not defensive.** `percent()` throws above 100, so
 * a day lane that starts with the week at 99 would have thrown inside `decide`
 * — and `decide` must be total. The window itself is the answer at that point.
 */
describe('a day lane that started with the week at ninety-nine', () => {
  const startedAt = instant(Date.UTC(2026, 8, 2, 16, 5))

  const spending = (percentSpent: number): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, startedAt)],
        deadline: instant(Date.UTC(2026, 8, 2, 22, 0)),
        startedAt,
        weekAtStart: week(99, startedAt),
        week: week(percentSpent, startedAt),
      },
      startedAt,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('decides rather than throwing on a budget the window cannot hold', () => {
    expect(() => spending(99)).not.toThrow()
  })

  it('has the last point of the window and spends it', () => {
    expect(spending(99)).toEqual(['alpha'])
  })

  it('is refused when the window itself is gone', () => {
    expect(spending(100)).toEqual([])
  })
})

/**
 * **A night that crosses the weekly reset keeps day seven's cap, and this is a
 * consequence he may want to overrule rather than a thing anyone asked for.**
 *
 * It follows from §2a read literally: a run keeps the usage day it began in, and
 * day 7 is a day it began in. Claimed at 00:05 on the reset Tuesday the run is
 * day 7, and `finalNightTakesAll` makes that cap the whole window. At 05:00 the
 * week rolls and the figure starts again near zero, but the run's cap does not
 * move, so it spends the new week's day 1 against a cap of 100 where the code
 * this replaced snapped to 14.29 at the roll.
 *
 * **This is the one direction in which the correction relaxes a cap.** It is
 * pinned here so a later ruling has something to change rather than something to
 * discover. Inventing a *"but snap at the weekly roll"* rule would be deriving a
 * rule he never stated, which is what the contract's first rule exists to stop.
 *
 * In practice it is bounded by the lane's own cutoff: the midnight lane stops
 * starting at 08:00, so the exposure is the three hours from the roll to the
 * deadline and not the new day.
 */
describe('a night claimed before the weekly reset and still running after it', () => {
  /** 1 September 2026 is a Tuesday, and the window rolls at 05:00. */
  const CLAIMED = instant(Date.UTC(2026, 8, 1, 4, 5))
  const afterTheRoll = instant(Date.UTC(2026, 8, 1, 10, 0))
  /** The lane's own cutoff, which is what actually bounds this. */
  const EIGHT = instant(Date.UTC(2026, 8, 1, 12, 0))

  const atNewWeek = (percentSpent: number): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, afterTheRoll)],
        deadline: EIGHT,
        startedAt: CLAIMED,
        week: week(percentSpent, afterTheRoll),
      },
      afterTheRoll,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('was day seven when it began, which is where its cap comes from', () => {
    expect(dayIndexOf(CLAIMED, WEEK, ZONE)).toBe(7)
  })

  it('is day one on the clock once the window has rolled', () => {
    expect(dayIndexOf(afterTheRoll, WEEK, ZONE)).toBe(1)
  })

  it('keeps day seven’s whole window, past day one’s 14.29', () => {
    expect(atNewWeek(30)).toEqual(['alpha'])
  })

  it('stops only at the cutoff, which is what bounds this in practice', () => {
    expect(
      decide(
        {
          ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
          phase: 'dispatching',
          queue: [task('alpha')],
          readings: [readingAt(20, EIGHT)],
          deadline: EIGHT,
          startedAt: CLAIMED,
          week: week(30, EIGHT),
        },
        EIGHT,
      ).commands.filter((c) => c.kind === 'start-task'),
    ).toEqual([])
  })
})

/** Fixtures for the blocks below, built fresh for each. */
const dayReissue = () => {
  const startedAt = instant(Date.UTC(2026, 8, 4, 23, 0))
  const later = instant(Date.UTC(2026, 8, 5, 0, 44))
  const CUTOFF = instant(Date.UTC(2026, 8, 5, 2, 0))

  /** Tuesday 8 September 05:00 New York, which every pane named that evening. */
  const RESET = instant(Date.UTC(2026, 8, 8, 9, 0))

  const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }

  const started: Event = {
    id: eventId('e-started'),
    at: startedAt,
    origin: ORIGIN,
    causedBy: null,
    kind: 'run.started',
  }

  const readFortyFour: Event = {
    id: eventId('e-read-44'),
    at: startedAt,
    kind: 'week.read',
    percent: percent(44),
    from: PANE,
    resetAt: RESET,
  }

  const reissuedToThree: Event = {
    id: eventId('e-reissued-3'),
    at: later,
    kind: 'week.reissued',
    percent: percent(3),
    from: PANE,
    resetAt: RESET,
    agreeing: 4,
  }

  const fold = (events: readonly Event[]): RunState =>
    events.reduce<RunState>(
      (s, e) => reduce(s, e),
      EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
    )

  const afterTheReissue = (): RunState => fold([started, readFortyFour, reissuedToThree])

  return {
    startedAt,
    later,
    CUTOFF,
    started,
    readFortyFour,
    reissuedToThree,
    fold,
    afterTheReissue,
  }
}

/**
 * **A day lane whose figure is reissued below where it started.**
 *
 * The 4 September shape, met by a lane that is already running: three idle
 * panes carrying 44 while four live ones paint 3, all seven naming the same
 * Tuesday reset. `classifyWeekFall` calls that `reissued` and `reduce` folds it
 * like a read, so the run's figure moves down to 3 — **below the 44 it budgeted
 * from**, because `weekAtStart` is written once and a reissue does not move it.
 *
 * Said in words, because the numbers alone do not say it: **the lane has spent
 * a negative amount of the week, and a negative spend is not over a cap.** It
 * is not a defect and it is not a licence either. The floor stayed where the
 * run began, so the lane can do no more than it could have done had the figure
 * never fallen; all that changed is that the reading it is measured against is
 * lower than the reading it was measured from.
 */
describe('a day lane whose figure was reissued below the one it started against', () => {
  const { later, afterTheReissue } = dayReissue()

  it('moves the run’s figure down to the reissued one', () => {
    expect(afterTheReissue().week?.percent).toBe(3)
  })

  it('leaves the figure it started against exactly where it was', () => {
    expect(afterTheReissue().weekAtStart?.percent).toBe(44)
  })

  it('has spent a negative amount of the week, which is what a reissue looks like', () => {
    const state = afterTheReissue()
    const spent = (state.week?.percent ?? 0) - (state.weekAtStart?.percent ?? 0)
    expect(spent).toBeLessThan(0)
    expect(spent).toBeCloseTo(-41, 6)
  })

  it('is not over its cap, because a negative spend is not an overspend', () => {
    const state = afterTheReissue()
    expect(weekCapFor(state, later)).toBeCloseTo(46.6, 6)
    expect(state.week?.percent).toBeLessThan(weekCapFor(state, later) ?? 0)
  })
})

describe('a day lane whose figure was reissued below the one it started against', () => {
  const {
    startedAt,
    later,
    CUTOFF,
    started,
    readFortyFour,
    reissuedToThree,
    fold,
    afterTheReissue,
  } = dayReissue()

  /**
   * Built explicitly rather than folded, for the reason the second 'the figure
   * a run began against' block gives: a folded state with no `run.claimed`
   * reads as a run that started without claiming and sends the daemon to
   * `Recovering`, which is an artifact of the fixture and not of the cap. The
   * two figures are the ones the fold produces.
   */
  const deciding = (weekPct: number, atStartPct: number): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, later)],
        deadline: CUTOFF,
        startedAt,
        weekAtStart: week(atStartPct, startedAt),
        week: week(weekPct, later),
      },
      later,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  it('starts its work rather than refusing it', () => {
    expect(deciding(3, 44)).toEqual(['alpha'])
  })

  /**
   * The reissue is not a free pass either: the cap is still the floor plus the
   * lane's daily share, so the lane stops at 46.6 exactly where it would have
   * stopped had nothing fallen. Climbing back past 46.6 is refused.
   */
  it('still stops at the cap it budgeted from, once the figure climbs back', () => {
    expect(fold([started, readFortyFour, reissuedToThree]).weekAtStart?.percent).toBe(44)
    expect(deciding(46.6, 44)).toEqual([])
  })

  /**
   * **A reissue anchors a run that had nothing to anchor to.** `run.ended`
   * clears `weekAtStart` and does not clear `week`, so a reissue can be the
   * first accepted reading a run sees. Folding it like a read gives the lane a
   * cap where refusing to would have left it with none at all — `weekCapFor`
   * answers `null` for a day lane with no `weekAtStart`, which is more headroom
   * and not less.
   */
  it('anchors a run whose first accepted reading is the reissue itself', () => {
    const state = fold([started, reissuedToThree])
    expect(state.weekAtStart?.percent).toBe(3)
    expect(weekCapFor(state, later)).toBeCloseTo(5.6, 6)
  })

  it('does not anchor a reissue read before the run started', () => {
    expect(fold([reissuedToThree]).weekAtStart).toBe(null)
  })

  it('keeps the reissue in the series a day’s own spend is computed from', () => {
    expect(afterTheReissue().weekReads.map((r) => r.percent)).toEqual([44, 3])
  })
})

/** Fixtures for the blocks below, built fresh for each. */
const nightReissue = () => {
  /** Five past midnight on the Thursday — still day 2, since the boundary is 05:00. */
  const CLAIMED = instant(Date.UTC(2026, 8, 3, 4, 5))
  const readingAt44 = instant(Date.UTC(2026, 8, 3, 9, 0))
  const reissuedAt = instant(Date.UTC(2026, 8, 3, 10, 0))
  /** The lane's own cutoff, which is what actually bounds this. */
  const EIGHT = instant(Date.UTC(2026, 8, 3, 12, 0))

  const RESET = instant(Date.UTC(2026, 8, 8, 9, 0))

  const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }

  const started: Event = {
    id: eventId('e-night-started'),
    at: CLAIMED,
    origin: ORIGIN,
    causedBy: null,
    kind: 'run.started',
  }

  const readFortyFour: Event = {
    id: eventId('e-night-read-44'),
    at: readingAt44,
    kind: 'week.read',
    percent: percent(44),
    from: PANE,
    resetAt: RESET,
  }

  const reissuedToThree: Event = {
    id: eventId('e-night-reissued-3'),
    at: reissuedAt,
    kind: 'week.reissued',
    percent: percent(3),
    from: PANE,
    resetAt: RESET,
    agreeing: 4,
  }

  const fold = (events: readonly Event[]): RunState =>
    events.reduce<RunState>((s, e) => reduce(s, e), {
      ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
      startedAt: CLAIMED,
    })

  const deciding = (percentSpent: number, now: Instant): readonly string[] =>
    decide(
      {
        ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
        phase: 'dispatching',
        queue: [task('alpha')],
        readings: [readingAt(20, now)],
        deadline: EIGHT,
        startedAt: CLAIMED,
        weekAtStart: week(44, readingAt44),
        week: week(percentSpent, now),
      },
      now,
    )
      .commands.filter((c) => c.kind === 'start-task')
      .map((c) => String(c.task))

  return {
    CLAIMED,
    readingAt44,
    reissuedAt,
    EIGHT,
    started,
    readFortyFour,
    reissuedToThree,
    fold,
    deciding,
  }
}

/**
 * **The night has no floor here, and this is where a reissue's headroom
 * actually lands.**
 *
 * The block above is the case the item asked for, and it is the smaller one. A
 * day lane is protected by `weekAtStart`: the field is written once, so a
 * reissue leaves the floor where the run began and buys the lane nothing. **A
 * night has no such term.** `weekCapFor` gives it `weekCapPct(day, …)` — the
 * cumulative share of the window at the day the run began in — and
 * `weekAtStart` is not read at all. So a reissue that moves the run's figure
 * from 44 to 3 on day 2 hands a night 41 points of immediate room, and nothing
 * blunts it.
 *
 * It follows from §2d read straight: a reissue is the window being reissued in
 * place, so the room is real, and the night's cap is the window itself. **It is
 * pinned as a consequence rather than as desired behavior**, the way the
 * weekly-roll case above is, so that a later ruling has a test to change rather
 * than a surprise to discover. If he wants a reissue bounded for the night — a
 * floor of its own, or a reissue that only ever restores room the run had at
 * its start — this is the test that changes. Inventing that bound here would be
 * deriving a rule he never stated.
 *
 * In practice it is bounded by the lane's own cutoff: the midnight lane stops
 * starting at 08:00.
 */
describe('a night whose figure was reissued below what it had already read', () => {
  const { CLAIMED, readingAt44, reissuedAt, deciding } = nightReissue()

  it('is refused at forty-four, which is past day two’s whole share', () => {
    expect(deciding(44, readingAt44)).toEqual([])
  })

  it('starts its work the moment a reissue drops the figure under that share', () => {
    expect(deciding(3, reissuedAt)).toEqual(['alpha'])
  })

  /**
   * The two states differ only in `week`. `weekAtStart` is 44 in both, and the
   * cap does not move — which is the whole point: for a night it is not a term.
   */
  it('has no weekAtStart term in its cap, so the floor a day lane gets is absent', () => {
    const held = {
      ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'night' }),
      startedAt: CLAIMED,
      weekAtStart: week(44, readingAt44),
    }
    expect(weekCapFor(held, reissuedAt)).toBeCloseTo(2 * DAILY_SHARE_PCT, 6)
    expect(weekCapFor({ ...held, weekAtStart: null }, reissuedAt)).toBeCloseTo(
      2 * DAILY_SHARE_PCT,
      6,
    )
    expect(weekCapFor({ ...held, weekAtStart: week(3, reissuedAt) }, reissuedAt)).toBeCloseTo(
      2 * DAILY_SHARE_PCT,
      6,
    )
  })
})

describe('a night whose figure was reissued below what it had already read', () => {
  const { reissuedAt, EIGHT, started, readFortyFour, reissuedToThree, fold, deciding } =
    nightReissue()

  it('is forty-one points of immediate room, and nothing in the model blunts it', () => {
    const state = fold([started, readFortyFour, reissuedToThree])
    const cap = weekCapFor(state, reissuedAt) ?? 0
    expect(state.weekAtStart?.percent).toBe(44)
    expect(cap - (state.week?.percent ?? 0)).toBeCloseTo(cap - 3, 6)
    expect((state.weekReads[0]?.percent ?? 0) - (state.week?.percent ?? 0)).toBe(41)
  })

  /** The cutoff is what actually bounds it, exactly as it bounds the weekly roll. */
  it('still stops at the lane’s own cutoff, which is what bounds this in practice', () => {
    expect(deciding(3, EIGHT)).toEqual([])
  })
})

/**
 * **`week.reset_moved` is a signal and folds to nothing.** The day index counts
 * from `budget.week.resets` and keeps counting from it; this is the record that
 * an instrument said the window rolls somewhere else, so a person can go and
 * look. A log written before the event replays to exactly the same state.
 */
describe('a payload reset that disagreed with the cadence', () => {
  const at = instant(Date.UTC(2026, 8, 4, 23, 0))

  const moved: Event = {
    id: eventId('e-reset-moved'),
    at,
    kind: 'week.reset_moved',
    configured: instant(Date.UTC(2026, 8, 8, 9, 0)),
    observed: instant(Date.UTC(2026, 8, 9, 9, 0)),
  }

  it('changes nothing at all about the run, beyond being in the record', () => {
    const before = EMPTY_RUN_STATE(SEED)
    const { recent, ...after } = reduce(before, moved)
    const { recent: _wasEmpty, ...was } = before
    expect(after).toEqual(was)
    expect(recent).toEqual([moved])
  })
})

/**
 * **A pool that meters itself is not gated by the Claude week.**
 *
 * The global cap measures one window — the Claude subscription's — and it ran
 * before the pool was even known, so a Codex-bound row was refused
 * `week-cap-reached` against a figure that had nothing to do with Codex.
 * Measured 19 September 2026: `positronic pools` reported
 * `claude 0/2 · waiting 41586s` beside `codex 0/3 · waiting 0s`. Eleven and a
 * half hours of rows waited on Claude while Codex sat at 1% of its own week.
 */
describe('a row whose pools all meter themselves', () => {
  const metered = { shape: 'window', ceilingPct: 95 } as const

  const POOLS = {
    claude: { concurrency: 2, budget: metered },
    codex: { concurrency: 3, budget: metered },
    'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
  } as const

  const codexRow: Task = {
    ...task('codex-row'),
    agent: { kind: 'codex', pool: 'codex-luna' },
  }

  /** 30% is over day two's 28.57% cap, which is what refuses today. */
  const overTheWeek = { week: week(30), queue: [codexRow] }

  it('starts although the Claude week is over its cap', () => {
    expect(startsIn(run({ ...overTheWeek, pools: POOLS }))).toEqual(['codex-row'])
  })

  it('is still refused when its own pool has no budget', () => {
    const unmetered = { ...POOLS, 'codex-luna': { concurrency: 3, parent: 'codex' } }
    expect(startsIn(run({ ...overTheWeek, pools: unmetered }))).toEqual([])
    expect(refusalsIn(run({ ...overTheWeek, pools: unmetered }))[0]?.why).toBe(
      'week-cap-reached',
    )
  })

  it('is still refused when no pools table exists at all', () => {
    expect(startsIn(run(overTheWeek))).toEqual([])
  })

  /** The backward-compatible path: an ordinary Claude row is unaffected. */
  it('leaves a row bound for an unmetered Claude pool refused', () => {
    const claudeOnly = { claude: { concurrency: 2 } }
    expect(startsIn(run({ week: week(30), pools: claudeOnly }))).toEqual([])
  })
})
