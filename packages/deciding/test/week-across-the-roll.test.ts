/**
 * **The reading a run is held to, when the run outlives the roll that made it.**
 *
 * `weekCapFor` has been anchored on the instant the run began since 2 September
 * 2026 — *"you do not get access to that additional cap space until you are
 * inside the run that BEGINS within reset day 2"* — and the figure that cap is
 * compared against was not anchored at all. It was the newest percentage any
 * pane had painted, whichever seven days that pane was painting.
 *
 * At 06:42 on Tuesday 8 September a queue-empty prompt told a run claimed at
 * 17:30 the day before that *"the week reads 0% against a cap of 100% for this
 * run"*, and under it offered the night more work. The run's own window was
 * spent to 95%. The 05:00 roll had happened at the top of the hour and the pane
 * was painting the window after it, so one sentence carried a cap from one week
 * and a figure from the next.
 *
 * Everything below replays that night. `weekForRun` moves no cap and refuses no
 * row; it decides which of the readings a run already holds is the one about the
 * run's own seven days.
 */

import { describe, expect, it } from 'vitest'

import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/reduce.js'
import { costPerPoint, instant, mins, paneId, percent, zone } from '../src/primitives.js'
import type { Instant, PaneId } from '../src/primitives.js'
import type { WeekPlan } from '../src/week.js'
import { weekForRun } from '../src/week.js'
import type { WeekReading } from '../src/window.js'

const NY = zone('America/New_York')

/** Decision 59 — the seven-day window resets Tuesdays at 05:00 local. */
const PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/** 2026-09-01 is a Tuesday. EDT is UTC−4 all week, so the roll is 09:00 UTC. */
const nyAt = (day: number, hour: number, minute = 0): Instant =>
  instant(Date.UTC(2026, 8, day, hour + 4, minute))

/** The roll this whole file is about: Tuesday 8 September at 05:00 New York. */
const ROLL = nyAt(8, 5)

const PANE: PaneId = paneId('wA:p1')

const SEED: RunSeed = {
  zone: NY,
  rate: costPerPoint(0.5),
  ceiling: percent(95),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  week: PLAN,
}

const read = (pct: number, at: Instant): WeekReading => ({
  percent: percent(pct),
  from: PANE,
  readAt: at,
  resetAt: null,
})

/**
 * The night of 7–8 September: claimed at 17:30 on the Monday, which is day 7 of
 * the window that opened on Tuesday the 1st, and still running at 06:42 on the
 * Tuesday after the roll.
 */
const CLAIMED = nyAt(7, 17, 30)
const AFTER_THE_ROLL = nyAt(8, 6, 42)

const runWith = (reads: readonly WeekReading[], startedAt: Instant | null): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  startedAt,
  weekReads: reads,
  week: reads[reads.length - 1] ?? null,
})

/** What the panes actually painted that night, in the order they painted it. */
const THAT_NIGHT = [
  read(88, nyAt(7, 18, 0)),
  read(93, nyAt(7, 23, 40)),
  read(95, nyAt(8, 4, 10)),
  read(0, nyAt(8, 5, 20)),
] as const

describe('a run that began before the roll', () => {
  const run = weekForRun(runWith(THAT_NIGHT, CLAIMED), AFTER_THE_ROLL)

  it("takes the figure its own window last stood at, not the pane's newest", () => {
    expect(run.reading?.percent).toBe(95)
  })

  it('names the roll it began before', () => {
    expect(run.rolledAt).toBe(ROLL)
  })

  it('keeps the figure painted after the roll, so a sentence can say whose it is', () => {
    expect(run.after?.percent).toBe(0)
  })

  /**
   * The whole defect in one line: the run had five points left against its cap,
   * and the prompt read it as a hundred.
   */
  it('is ninety-five where the live reading was nought', () => {
    expect(run.reading?.percent).not.toBe(run.after?.percent)
  })
})

describe('a run asked again over the same readings', () => {
  it('answers for the window asked about, and for a reading that arrived since', () => {
    const asked = (reads: readonly WeekReading[], started: Instant) => {
      const { reading, after } = weekForRun(runWith(reads, started), AFTER_THE_ROLL)
      return [reading?.percent, after?.percent]
    }
    const before = nyAt(1, 2)
    expect(asked(THAT_NIGHT, CLAIMED)).toEqual([95, 0])
    expect(asked(THAT_NIGHT, before)).toEqual([undefined, 0])
    expect(asked(THAT_NIGHT, CLAIMED)).toEqual([95, 0])
    expect(asked([...THAT_NIGHT, read(4, nyAt(8, 6))], CLAIMED)).toEqual([95, 4])
  })
})

describe('a run that has not crossed a roll', () => {
  /** The same night, read at 04:10 — before the roll, so nothing has moved. */
  const run = weekForRun(runWith(THAT_NIGHT.slice(0, 3), CLAIMED), nyAt(8, 4, 10))

  it("takes the live figure, because it is the run's own", () => {
    expect(run.reading?.percent).toBe(95)
  })

  it('names no roll', () => {
    expect(run.rolledAt).toBeNull()
  })

  it('has nothing on the far side of one', () => {
    expect(run.after).toBeNull()
  })
})

/**
 * **A run with no start has no window to be anchored to**, so the live figure is
 * the only answer there is — the same rule `weekCapFor` applies to `now`.
 */
describe('a run that has not started', () => {
  const run = weekForRun(runWith(THAT_NIGHT, null), AFTER_THE_ROLL)

  it('takes the live figure', () => {
    expect(run.reading?.percent).toBe(0)
  })

  it('names no roll', () => {
    expect(run.rolledAt).toBeNull()
  })
})

/**
 * §5.8, applied to a window rather than to an instrument. A run whose own window
 * nobody painted has **no figure**, and the figure standing after the roll is not
 * a substitute for it. Reachable: a night that claims at 04:55 and reads nothing
 * until the panes come back at 05:20 is in exactly this state.
 */
describe('a run whose own window nobody read', () => {
  const run = weekForRun(runWith([read(0, nyAt(8, 5, 20))], nyAt(8, 4, 55)), AFTER_THE_ROLL)

  it('answers no reading rather than the one after the roll', () => {
    expect(run.reading).toBeNull()
  })

  it('still names the roll, so the absence can be explained by it', () => {
    expect(run.rolledAt).toBe(ROLL)
  })

  it("keeps the figure that is not this run's", () => {
    expect(run.after?.percent).toBe(0)
  })
})

/**
 * `run.ended` clears `startedAt` and `weekAtStart` and deliberately clears
 * neither `week` nor `weekReads`, so a log holding two runs holds both runs'
 * readings. A reading from the window *before* the run's own is not the run's
 * figure either, and taking the newest thing older than the roll would have made
 * it one.
 */
describe("readings from a window earlier than the run's own", () => {
  const run = weekForRun(
    runWith([read(71, nyAt(1, 2, 0)), read(0, nyAt(8, 5, 20))], CLAIMED),
    AFTER_THE_ROLL,
  )

  it("does not reach back past the roll that opened the run's window", () => {
    expect(run.reading).toBeNull()
  })
})

/**
 * The roll taken is the **first** one the run crossed rather than the most
 * recent, so a run that somehow outlived two of them still reports the window it
 * began in. Nothing schedules a run that long; the arithmetic answers anyway.
 */
describe('a run that outlived two rolls', () => {
  const run = weekForRun(
    runWith([read(60, nyAt(3, 12, 0)), read(40, nyAt(10, 12, 0))], nyAt(2, 12, 0)),
    nyAt(16, 12, 0),
  )

  it('names the roll that closed its own window', () => {
    expect(run.rolledAt).toBe(ROLL)
  })

  it('takes a figure from inside that window and no later one', () => {
    expect(run.reading?.percent).toBe(60)
  })
})
