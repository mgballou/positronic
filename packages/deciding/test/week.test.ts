import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { instant, percent, zone } from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'
import type { WeekPlan } from '../src/week.js'
import {
  DAILY_SHARE_PCT,
  DAYS_IN_THE_WEEK,
  DEFAULT_WEEK_PLAN,
  classifyWeekFall,
  dayIndexOf,
  dayStartAt,
  insideHisDay,
  laneRoleForHour,
  nextWeekResetAt,
  nightFloorPct,
  resetDisagreement,
  weekCapPct,
  weekHeadroomPct,
  weekResetAt,
} from '../src/week.js'

const NY = zone('America/New_York')

/** Decision 59 — the seven-day window resets Tuesdays at 05:00 local. */
const PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

const CEILING = percent(95)

/** 2026-09-01 is a Tuesday. EDT is UTC−4 all week. */
const nyAt = (day: number, hour: number, minute = 0): ReturnType<typeof instant> =>
  instant(Date.UTC(2026, 8, day, hour + 4, minute))

describe('the day of the week window', () => {
  it('is day one from the reset itself', () => {
    expect(dayIndexOf(nyAt(1, 5), PLAN, NY)).toBe(1)
  })

  it('is still day one just before the next boundary', () => {
    expect(dayIndexOf(nyAt(2, 4, 59), PLAN, NY)).toBe(1)
  })

  it('turns over at the reset hour rather than at midnight', () => {
    expect(dayIndexOf(nyAt(2, 5), PLAN, NY)).toBe(2)
  })

  it('is the previous day at five past midnight, before the boundary', () => {
    expect(dayIndexOf(nyAt(3, 0, 5), PLAN, NY)).toBe(2)
  })

  it('is the next day at half past five the same morning', () => {
    expect(dayIndexOf(nyAt(3, 5, 30), PLAN, NY)).toBe(3)
  })

  it('reaches day seven on the Monday', () => {
    expect(dayIndexOf(nyAt(7, 6), PLAN, NY)).toBe(7)
  })

  it('is still day seven in the small hours of the next Tuesday', () => {
    expect(dayIndexOf(nyAt(8, 3), PLAN, NY)).toBe(7)
  })

  it('goes back to day one when the reset comes round again', () => {
    expect(dayIndexOf(nyAt(8, 5), PLAN, NY)).toBe(1)
  })
})

describe('when this week began', () => {
  it('keeps the default reset at 09:00 UTC in a non-UTC run zone', () => {
    const now = instant(Date.UTC(2026, 8, 1, 10))
    expect(weekResetAt(now, DEFAULT_WEEK_PLAN, NY)).toBe(instant(Date.UTC(2026, 8, 1, 9)))
  })

  it('anchors default day shares and the next reset in UTC', () => {
    const afterReset = instant(Date.UTC(2026, 8, 2, 9))
    expect(dayIndexOf(afterReset, DEFAULT_WEEK_PLAN, NY)).toBe(2)
    expect(dayStartAt(afterReset, DEFAULT_WEEK_PLAN, NY)).toBe(afterReset)
    expect(nextWeekResetAt(afterReset, DEFAULT_WEEK_PLAN, NY)).toBe(instant(Date.UTC(2026, 8, 8, 9)))
  })

  it('is the most recent reset at or before now', () => {
    expect(weekResetAt(nyAt(3, 12), PLAN, NY)).toBe(nyAt(1, 5))
  })

  it('is last week when this week has not reached its reset', () => {
    expect(weekResetAt(nyAt(8, 3), PLAN, NY)).toBe(nyAt(1, 5))
  })

  it('is today when the reset has just passed', () => {
    expect(weekResetAt(nyAt(8, 5), PLAN, NY)).toBe(nyAt(8, 5))
  })
})

describe('when the day the run is in began', () => {
  it('is the reset itself on day one', () => {
    expect(dayStartAt(nyAt(1, 9), PLAN, NY)).toBe(nyAt(1, 5))
  })

  it('is the reset hour on the day it is, not midnight', () => {
    expect(dayStartAt(nyAt(3, 12), PLAN, NY)).toBe(nyAt(3, 5))
  })

  it('is yesterday morning at five past midnight', () => {
    expect(dayStartAt(nyAt(3, 0, 5), PLAN, NY)).toBe(nyAt(2, 5))
  })

  it('is the last boundary of the week in the small hours before a reset', () => {
    expect(dayStartAt(nyAt(8, 3), PLAN, NY)).toBe(nyAt(7, 5))
  })
})

/**
 * His day is 08:00 to 22:00 and the loop is 00:05 to 08:00. They do not touch,
 * which is the fact the whole model rests on.
 */
describe('whether the clock is inside his day', () => {
  it('is not, five past midnight, when the midnight lane starts', () => {
    expect(insideHisDay(nyAt(3, 0, 5), PLAN, NY)).toBe(false)
  })

  it('is, from the moment his day opens', () => {
    expect(insideHisDay(nyAt(3, 8), PLAN, NY)).toBe(true)
  })

  it('is not, in the last minute before it opens', () => {
    expect(insideHisDay(nyAt(3, 7, 59), PLAN, NY)).toBe(false)
  })

  it('is, at the noon lane’s hour', () => {
    expect(insideHisDay(nyAt(3, 12), PLAN, NY)).toBe(true)
  })

  it('is, in the last minute before it closes', () => {
    expect(insideHisDay(nyAt(3, 21, 59), PLAN, NY)).toBe(true)
  })

  it('is not, from the moment it closes', () => {
    expect(insideHisDay(nyAt(3, 22), PLAN, NY)).toBe(false)
  })

  it('is not at eleven at night, when he is preparing for bed', () => {
    expect(insideHisDay(nyAt(3, 23), PLAN, NY)).toBe(false)
  })

  it('takes the bounds from config rather than from a constant', () => {
    const late: WeekPlan = { ...PLAN, humanDay: { from: '06:00', to: '23:30' } }
    expect(insideHisDay(nyAt(3, 23), late, NY)).toBe(true)
    expect(insideHisDay(nyAt(3, 7), late, NY)).toBe(true)
  })
})

describe("one day's share of the window", () => {
  it('is a seventh of it', () => {
    expect(DAILY_SHARE_PCT).toBeCloseTo(14.2857, 4)
  })
})

/**
 * Which consumer a lane is, read off the hour it wakes. It is settled at claim
 * time and never re-read, so a night crossing 08:00 stays the night.
 */
describe('which consumer a lane is', () => {
  it('is the night when it wakes at five past midnight', () => {
    expect(laneRoleForHour(0, PLAN)).toBe('night')
  })

  it('is a day lane when it wakes at noon', () => {
    expect(laneRoleForHour(12, PLAN)).toBe('day')
  })

  it('is the night at seven, before his day opens', () => {
    expect(laneRoleForHour(7, PLAN)).toBe('night')
  })

  it('is a day lane on the hour his day opens', () => {
    expect(laneRoleForHour(8, PLAN)).toBe('day')
  })

  it('is the night on the hour his day closes', () => {
    expect(laneRoleForHour(22, PLAN)).toBe('night')
  })

  /** The small cap cannot starve the night. The large one can. */
  it('is a day lane when the hour cannot be read, which is the safe answer', () => {
    expect(laneRoleForHour(null, PLAN)).toBe('day')
  })

  it('takes his hours from config rather than from a constant', () => {
    const early: WeekPlan = { ...PLAN, humanDay: { from: '05:00', to: '12:00' } }
    expect(laneRoleForHour(12, early)).toBe('night')
    expect(laneRoleForHour(6, early)).toBe('day')
  })
})

/**
 * **The night runs last and is bounded by the window itself.**
 *
 * It gets no share of its own and needs none: everything his day and the noon
 * lane declined to spend is already the night's by the time it starts.
 */
describe("the night's cap", () => {
  const cap = (day: number) => weekCapPct(day, PLAN, 'night', CEILING)

  it('is one whole share on day one', () => {
    expect(cap(1)).toBeCloseTo(14.29, 2)
  })

  it('banks a quiet day for a later one', () => {
    expect(cap(2)).toBeCloseTo(28.57, 2)
  })

  it('reaches day three', () => {
    expect(cap(3)).toBeCloseTo(42.86, 2)
  })

  it('reaches day four', () => {
    expect(cap(4)).toBeCloseTo(57.14, 2)
  })

  it('reaches day five', () => {
    expect(cap(5)).toBeCloseTo(71.43, 2)
  })

  it('reaches day six', () => {
    expect(cap(6)).toBeCloseTo(85.71, 2)
  })

  /**
   * *"the day 7 night lane should be able to utilize 100% of the 7 day."* The
   * ceiling holds room back for the rest of a window, and on the last night
   * there is no rest of it.
   */
  it('is the whole window on the last night', () => {
    expect(cap(7)).toBe(100)
  })

  it('never has the five-hour ceiling applied to it', () => {
    for (let day = 1; day <= DAYS_IN_THE_WEEK; day += 1) {
      expect(weekCapPct(day, PLAN, 'night', CEILING)).toBe(
        weekCapPct(day, PLAN, 'night', percent(50)),
      )
    }
  })

  it('takes the ceiling on the last night only when told to stop short', () => {
    const held: WeekPlan = { ...PLAN, finalNightTakesAll: false }
    expect(weekCapPct(7, held, 'night', CEILING)).toBe(95)
  })
})

/**
 * **The lane that runs ahead of the night, capped so it cannot starve it.**
 *
 * > *"I wouldn't want the noon lane to run up the full 11 percent, then I use
 * > my own amount to do some job applications, and then the night lane (the
 * > bigger lane) can't run anything at all that night."*
 *
 * **Since 2 September 2026 this column refuses nothing.** A day lane is held to
 * a budget above the figure standing when it started — `weekCapFor` — because
 * comparing this column against the *cumulative* week put 5.2 against 17 on day
 * 2 and refused every row. What is pinned here is the term the night's floor is
 * the remainder of: the most those lanes can take of day N.
 */
describe('what the lanes ahead of the night may take', () => {
  const cap = (day: number) => weekCapPct(day, PLAN, 'day', CEILING)

  it('is its measured share on day one', () => {
    expect(cap(1)).toBeCloseTo(2.6, 6)
  })

  it('accumulates like the night does', () => {
    expect(cap(2)).toBeCloseTo(5.2, 6)
    expect(cap(3)).toBeCloseTo(7.8, 6)
  })

  it('reaches its whole week by day seven', () => {
    expect(cap(7)).toBeCloseTo(18.2, 6)
  })

  /** It is not exempt on the last day. The night is what day 7 is for. */
  it('does not take the window on the last day', () => {
    expect(cap(7)).toBeLessThan(weekCapPct(7, PLAN, 'night', CEILING))
  })
})

/**
 * **The point of the whole change.**
 *
 * If his day and the noon lane both spend to their caps, on every day, the
 * night still has 8.69% a day. Not most days — every day. The failure this
 * catches is a reserve subtracted once instead of per day, which erodes the
 * floor to 6.5 by day three and reads fine on day one.
 */
describe("the night's floor", () => {
  it('is a day\u2019s share less his reserve and the noon lane\u2019s', () => {
    expect(nightFloorPct(1, PLAN)).toBeCloseTo(8.69, 2)
  })

  it('holds on every day of the week, with everything ahead of it at its cap', () => {
    for (let day = 1; day <= DAYS_IN_THE_WEEK; day += 1) {
      const night = weekCapPct(day, PLAN, 'night', CEILING)
      const noonTook = weekCapPct(day, PLAN, 'day', CEILING)
      const heTook = day * PLAN.humanReservePct

      expect(night - noonTook - heTook).toBeCloseTo(nightFloorPct(day, PLAN), 6)
      /** 8.6857…, which is the 8.69 of the spec's table to two places. */
      expect(night - noonTook - heTook).toBeCloseTo(day * 8.6857, 2)
    }
  })

  it('grows by one floor a day and never erodes', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: DAYS_IN_THE_WEEK }), (day) => {
        const step = nightFloorPct(day, PLAN) - nightFloorPct(day - 1, PLAN)
        expect(step).toBeCloseTo(DAILY_SHARE_PCT - 3 - 2.6, 10)
        expect(step).toBeCloseTo(8.69, 2)
      }),
    )
  })

  it('is what is left over, for any split of the two consumers ahead of it', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: DAYS_IN_THE_WEEK - 1 }),
        fc.double({ min: 0, max: 6, noNaN: true }),
        fc.double({ min: 0, max: 6, noNaN: true }),
        (day, reserve, noon) => {
          const plan: WeekPlan = { ...PLAN, humanReservePct: reserve, noonDailyPct: noon }
          const night = weekCapPct(day, plan, 'night', CEILING)
          const ahead = weekCapPct(day, plan, 'day', CEILING) + day * reserve

          expect(night - ahead).toBeCloseTo(nightFloorPct(day, plan), 6)
        },
      ),
    )
  })
})

/** Tuesday 8 September 05:00 New York, which is the reset the panes carried. */
const NEXT_RESET = nyAt(8, 5)
const OTHER_RESET = nyAt(9, 5)

const read = (spent: number, at: Instant, resetAt: Instant | null = null) => ({
  percent: percent(spent),
  readAt: at,
  resetAt,
})

/**
 * **A fall the payload confirms is a reissue, and every other fall is a pane.**
 *
 * *"7 day does not fall, something was incorrect."* His ruling of 1 September,
 * against a scrape, where the only fall the instrument could show was a pane
 * that had not painted yet. It is refined here, not overturned: the payload can
 * say the same figure was painted by two or more **live** panes with the reset
 * unmoved, which is the window reissued in place — *"we treat this as day four
 * and we can spend up the usage."* One instrument falling on its own is still
 * a defect and is still refused.
 */
describe('a weekly figure that fell', () => {
  it('is a rise when nothing was read before it', () => {
    expect(classifyWeekFall(null, read(3, nyAt(3, 12)), PLAN, NY, 0)).toBe('rose')
  })

  it('is a rise when the figure rose', () => {
    expect(classifyWeekFall(read(3, nyAt(3, 11)), read(4, nyAt(3, 12)), PLAN, NY, 0)).toBe(
      'rose',
    )
  })

  it('held when the figure did not move', () => {
    expect(classifyWeekFall(read(3, nyAt(3, 11)), read(3, nyAt(3, 12)), PLAN, NY, 0)).toBe(
      'held',
    )
  })

  /** The 14:46 reading of 1 September: a pane resumed after five idle hours. */
  it('is unpainted when a freshly resumed pane paints nothing spent', () => {
    expect(classifyWeekFall(read(3, nyAt(3, 11)), read(0, nyAt(3, 14, 46)), PLAN, NY, 0)).toBe(
      'unpainted',
    )
  })

  it('is unpainted for one point as much as for three', () => {
    expect(classifyWeekFall(read(41, nyAt(3, 11)), read(40, nyAt(3, 12)), PLAN, NY, 0)).toBe(
      'unpainted',
    )
  })

  /** The one honest fall in the week, and the reason this needed the cadence. */
  it('is the reset across the weekly roll', () => {
    expect(classifyWeekFall(read(90, nyAt(8, 3)), read(2, nyAt(8, 6)), PLAN, NY, 0)).toBe(
      'reset',
    )
  })

  it('is unpainted again after the reset, between two readings of the new week', () => {
    expect(classifyWeekFall(read(2, nyAt(8, 6)), read(0, nyAt(8, 7)), PLAN, NY, 0)).toBe(
      'unpainted',
    )
  })
})

describe('a weekly figure that fell', () => {
  /**
   * **The 4 September shape.** Four live panes agreed on `7d 2–3%` against
   * three idle panes carrying 44–48, with `resets_at` the same Tuesday on all
   * seven. Nothing in either repository could say which was true, and his
   * ruling was made on the low figure.
   */
  it('is a reissue when live panes agree and the reset has not moved', () => {
    expect(
      classifyWeekFall(
        read(44, nyAt(4, 19), NEXT_RESET),
        read(3, nyAt(4, 20, 44), NEXT_RESET),
        PLAN,
        NY,
        4,
      ),
    ).toBe('reissued')
  })

  it('is a reissue at exactly two agreeing readings, which is the whole threshold', () => {
    expect(
      classifyWeekFall(
        read(44, nyAt(4, 19), NEXT_RESET),
        read(3, nyAt(4, 20, 44), NEXT_RESET),
        PLAN,
        NY,
        2,
      ),
    ).toBe('reissued')
  })

  /** §2d's last sentence, and it is not negotiable: one instrument can be wrong. */
  it('is unpainted at one agreeing reading, however clear the reset is', () => {
    expect(
      classifyWeekFall(
        read(44, nyAt(4, 19), NEXT_RESET),
        read(3, nyAt(4, 20, 44), NEXT_RESET),
        PLAN,
        NY,
        1,
      ),
    ).toBe('unpainted')
  })

  it('is unpainted when the panes agree but the reset moved under them', () => {
    expect(
      classifyWeekFall(
        read(44, nyAt(4, 19), NEXT_RESET),
        read(3, nyAt(4, 20, 44), OTHER_RESET),
        PLAN,
        NY,
        4,
      ),
    ).toBe('unpainted')
  })

  it('is unpainted when only one end of the pair stated a reset', () => {
    expect(
      classifyWeekFall(
        read(44, nyAt(4, 19), null),
        read(3, nyAt(4, 20, 44), NEXT_RESET),
        PLAN,
        NY,
        4,
      ),
    ).toBe('unpainted')
  })

  /** *"or both null"* — two instruments that state no reset have not moved one. */
  it('counts two unstated resets as unmoved', () => {
    expect(classifyWeekFall(read(44, nyAt(4, 19)), read(3, nyAt(4, 20, 44)), PLAN, NY, 4)).toBe(
      'reissued',
    )
  })
})

describe('a weekly figure that fell', () => {
  /** The roll is checked first: a genuine reset needs no corroboration. */
  it('calls the weekly roll a reset even when live panes agree on the new figure', () => {
    expect(
      classifyWeekFall(
        read(90, nyAt(8, 3), NEXT_RESET),
        read(2, nyAt(8, 6), NEXT_RESET),
        PLAN,
        NY,
        4,
      ),
    ).toBe('reset')
  })

  /**
   * **No sequence of readings from one live pane ever produces a reissue.**
   *
   * One pane is at most one live reading painting the figure, so `agreeing` is
   * 0 or 1 whatever the pane does — that is what "one pane" means as a number,
   * and it is the only thing the threshold can be stated against here. Whatever
   * the pane paints, in whatever order, and whether or not it states a reset,
   * the answer is never `reissued`. It is the protection the boolean bought,
   * kept intact.
   */
  it('never reads a reissue out of one live pane, whatever it paints', () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: 0, max: 100, noNaN: true }), { minLength: 2, maxLength: 12 }),
        fc.integer({ min: 0, max: 1 }),
        fc.option(fc.constant(NEXT_RESET), { nil: null }),
        (spent, agreeing, resetAt) => {
          let previous: ReturnType<typeof read> | null = null
          spent.forEach((p, i) => {
            /** An hour apart from the Thursday noon, so no roll falls between them. */
            const next = read(p, nyAt(3, 12 + i), resetAt)
            expect(classifyWeekFall(previous, next, PLAN, NY, agreeing)).not.toBe('reissued')
            previous = next
          })
        },
      ),
    )
  })
})

/**
 * **The reset the cadence implies, which is what a payload's own reset is
 * measured against.** `weekResetAt` answers the one behind; this answers the one
 * ahead, because a payload states the reset it is counting down to.
 */
describe('the next reset the cadence implies', () => {
  it('is the coming Tuesday from the middle of the week', () => {
    expect(nextWeekResetAt(nyAt(4, 20, 44), PLAN, NY)).toBe(nyAt(8, 5))
  })

  it('is a week on from the reset hour itself, not the same instant', () => {
    expect(nextWeekResetAt(nyAt(1, 5), PLAN, NY)).toBe(nyAt(8, 5))
  })

  it('is the same day at the reset hour, one minute before it', () => {
    expect(nextWeekResetAt(nyAt(8, 4, 59), PLAN, NY)).toBe(nyAt(8, 5))
  })

  it('is always a whole week after the one behind', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 7 * 24 * 60 }), (minutes) => {
        const now = instant(nyAt(1, 5) + minutes * 60_000)
        expect(nextWeekResetAt(now, PLAN, NY) - weekResetAt(now, PLAN, NY)).toBe(
          7 * 24 * 3_600_000,
        )
      }),
    )
  })
})

/**
 * **The payload wins, and a signal says so.** The day index keeps counting from
 * `budget.week.resets`, which is his decision; this is the record that an
 * instrument disagreed, so a person can go and look. An hour of slack leaves a
 * clock change and a lenient rounding below the threshold.
 */
describe('a payload reset that disagrees with the cadence', () => {
  const NOW = nyAt(4, 20, 44)
  const CONFIGURED = nyAt(8, 5)

  it('reports nothing when no instrument stated a reset', () => {
    expect(resetDisagreement(null, NOW, PLAN, NY)).toBe(null)
  })

  it('reports nothing when the instrument agrees exactly', () => {
    expect(resetDisagreement(CONFIGURED, NOW, PLAN, NY)).toBe(null)
  })

  it('reports nothing for an hour of slack, which is a clock change', () => {
    expect(resetDisagreement(instant(CONFIGURED + 3_600_000), NOW, PLAN, NY)).toBe(null)
    expect(resetDisagreement(instant(CONFIGURED - 3_600_000), NOW, PLAN, NY)).toBe(null)
  })

  it('reports both figures once the gap is more than an hour', () => {
    const observed = instant(CONFIGURED + 3_600_000 + 60_000)
    expect(resetDisagreement(observed, NOW, PLAN, NY)).toEqual({
      configured: CONFIGURED,
      observed,
    })
  })

  it('reports a window that rolled to another day of the week', () => {
    expect(resetDisagreement(nyAt(9, 5), NOW, PLAN, NY)?.configured).toBe(CONFIGURED)
  })
})

/**
 * **His worked example, 31 August at eleven at night.**
 *
 * > *"At 11 PM when I prepare for bed, I have ~20% 7 day usage remaining. The
 * > reset is approaching at 5 AM on September 1st. So, that entire 20% can be
 * > utilized in the midnight run that begins at 00:05 on september 1st."*
 *
 * 31 August 2026 is a Monday — day 7 of the week that opened Tuesday 25 August.
 */
describe('the thirty-first of August at eleven at night', () => {
  const ELEVEN_PM = instant(Date.UTC(2026, 7, 31, 23 + 4, 0))

  /**
   * `weekCapAt(now, …)` used to answer these three, and it was deleted on
   * 2 September 2026 with the belief it carried — that a run's cap is read off
   * the clock each tick. The arithmetic under it is unchanged and is what these
   * pin; `weekCapFor` is where a *run's* cap is decided, and `week-cap.test.ts`
   * holds it, because it is about a run and not about an instant.
   */
  const capAt = (role: 'night' | 'day') =>
    weekCapPct(dayIndexOf(ELEVEN_PM, PLAN, NY), PLAN, role, CEILING)

  it('is day seven of the window', () => {
    expect(dayIndexOf(ELEVEN_PM, PLAN, NY)).toBe(7)
  })

  it('leaves the whole window to the midnight run, and not merely most of it', () => {
    expect(capAt('night')).toBe(100)
  })

  /** Eighty per cent spent. Every point of the remaining twenty is the night's. */
  it('refuses nothing at eighty per cent spent', () => {
    expect(capAt('night')).toBeGreaterThan(80 + 20 - 1e-9)
  })

  /**
   * The `day` column is no longer a cap anything is refused on — a lane ahead
   * of the night is capped from its own starting reading now. It survives as
   * the term in the night's floor: the most those lanes can take of day seven.
   */
  it('still says what the lanes ahead of the night may take of that day', () => {
    expect(capAt('day')).toBeCloseTo(18.2, 6)
  })
})

/** Retained: his day still bounds nothing but the lane classification. */
describe('his day, which is now only a lane classifier', () => {
  it('does not contain five past midnight', () => {
    expect(insideHisDay(nyAt(3, 0, 5), PLAN, NY)).toBe(false)
  })

  it('contains the noon lane\u2019s hour', () => {
    expect(insideHisDay(nyAt(3, 12), PLAN, NY)).toBe(true)
  })

  it('does not contain eleven at night', () => {
    expect(insideHisDay(nyAt(3, 23), PLAN, NY)).toBe(false)
  })
})

/**
 * M7-13 — the subtraction lives here rather than at the caller that prints it,
 * so the agent repo asking what is left and the daemon deciding what to refuse
 * are reading the same figure.
 */
describe('what is left before the cap', () => {
  it('is the distance from the figure to the cap', () => {
    expect(weekHeadroomPct(percent(57.14), percent(2))).toBeCloseTo(55.14, 6)
  })

  it('goes negative for a run already over, rather than clamping at zero', () => {
    expect(weekHeadroomPct(percent(DAILY_SHARE_PCT), percent(17))).toBeCloseTo(
      DAILY_SHARE_PCT - 17,
      6,
    )
  })

  it('is nothing when there is no cap to be under', () => {
    expect(weekHeadroomPct(null, percent(17))).toBeNull()
  })

  it('is nothing when no figure has been read, which is not a headroom of zero', () => {
    expect(weekHeadroomPct(percent(57.14), null)).toBeNull()
  })
})
