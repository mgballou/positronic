import { describe, expect, it } from 'vitest'

import { clockFace, instant, paneId, percent } from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'
import type { WindowReading } from '../src/window.js'
import { isCurrent, weekReading } from '../src/window.js'

const NOW = instant(Date.UTC(2026, 8, 1, 12, 5))
const ZONE = 'UTC' as never

const pane = (
  id: string,
  window: number,
  face: string,
  week: number | null,
  weekResetAt: Instant | null = null,
  instrument: 'payload' | 'scrape' | undefined = 'scrape',
): WindowReading => ({
  kind: 'reading',
  percent: percent(window),
  resetFace: clockFace(face),
  weekPercent: week === null ? null : percent(week),
  weekResetAt,
  instrument,
  readAt: NOW,
  source: paneId(id),
  paneState: 'working',
})

/**
 * A pane that wrote a `five_hour` block while it was working, which is the whole
 * of what `live` means and the whole of what makes a reading `'payload'`.
 */
const live = (
  id: string,
  week: number | null,
  weekResetAt: Instant | null = null,
): WindowReading => pane(id, 13, '2:00pm', week, weekResetAt, 'payload')

const TUESDAY = instant(Date.UTC(2026, 8, 8, 9, 0))
const A_WEEK_ON = instant(Date.UTC(2026, 8, 15, 9, 0))

describe('the weekly figure across the panes', () => {
  it('is nothing when no pane painted one', () => {
    expect(weekReading([pane('wA:p1', 40, '2:00pm', null)])).toBeNull()
  })

  it('is nothing when there are no panes at all', () => {
    expect(weekReading([])).toBeNull()
  })

  it('takes the highest, which errs toward refusing to start', () => {
    const read = weekReading([
      pane('wA:p1', 40, '2:00pm', 22),
      pane('wB:p1', 41, '2:00pm', 27),
      pane('wC:p1', 40, '2:00pm', 25),
    ])

    expect(read?.percent).toBe(27)
  })

  it('names the pane it took the figure from', () => {
    const read = weekReading([pane('wA:p1', 40, '2:00pm', 22), pane('wB:p1', 41, '2:00pm', 27)])

    expect(read?.from).toBe('wB:p1')
  })

  it('ignores a pane that painted no weekly figure rather than reading it as zero', () => {
    const read = weekReading([
      pane('wA:p1', 40, '2:00pm', 22),
      pane('wB:p1', 41, '2:00pm', null),
    ])

    expect(read?.percent).toBe(22)
  })

  /**
   * The five-hour rule does not carry over. `isCurrent` discards a reading
   * whose face resolves past the window's own length, because that reading
   * describes a window which no longer exists. A week does not stop existing at
   * the same speed: a pane painted nine hours ago still describes this week,
   * and since the figure only rises inside a week it is a lower bound rather
   * than a wrong answer. The highest lower bound is the one to take.
   */
  it('keeps the figure from a pane the five-hour rule threw away', () => {
    const frozen = pane('wE:p2', 100, '12:00am', 31)
    expect(isCurrent(frozen, NOW, ZONE)).toBe(false)
    expect(weekReading([frozen])?.percent).toBe(31)
  })

  it('carries when the pane was read, since nothing in the figure says so', () => {
    expect(weekReading([pane('wA:p1', 40, '2:00pm', 22)])?.readAt).toBe(NOW)
  })

  /**
   * The reset belongs to the reading the figure came from, not to the set. A
   * pane reading lower carries its own reset and this must not pick it up along
   * the way, or the run would count its week from an instant no instrument ever
   * paired with the figure it is spending against.
   *
   * **The winning pane is first in the array on purpose.** With it last, code
   * that carried whatever the last reading held would pass — and carrying the
   * last reading's reset is the exact bug this test exists to catch.
   */
  it('carries the reset of the reading it took the figure from', () => {
    const read = weekReading([
      pane('wB:p1', 41, '2:00pm', 27, TUESDAY),
      pane('wA:p1', 40, '2:00pm', 22, A_WEEK_ON),
    ])

    expect(read?.percent).toBe(27)
    expect(read?.resetAt).toBe(TUESDAY)
  })

  /** A scrape carries no weekly reset, and `null` is nobody read one. */
  it('is null when the reading it took carried no reset', () => {
    expect(weekReading([pane('wA:p1', 40, '2:00pm', 22)])?.resetAt).toBeNull()
  })
})

/**
 * **The 4 September reading, which is the case the rule was written for.**
 *
 * Seven panes on one account in one minute, all naming Tuesday 8 September
 * 05:00 as the reset. Three had been idle since 15:53 and repainted a copy of
 * what they last saw — 46, 47 and 48. Four were working and wrote a `five_hour`
 * block with it — 1 and 6. Taking the highest of the seven answers 48, which is
 * a figure no instrument measured that minute, and the run would then be
 * refused against a week it has not spent.
 *
 * These figures are measured status-line readings: four live panes at 2-3
 * against three idle at 44-48. The committed seven are from the same day and
 * carry the same shape with a wider spread. **The property is what
 * the item is about and it is untouched:** the highest live figure loses to no
 * idle one.
 */
describe('a figure measured now beats a figure remembered from hours ago', () => {
  const WEEK_RESETS = instant(1_788_858_000_000)

  const FOUR_SEPTEMBER: readonly WindowReading[] = [
    pane('wDT:p1', 41, '2:00pm', 46, null),
    pane('wDV:p1', 41, '2:00pm', 47, null),
    pane('wDZ:p1', 41, '2:00pm', 48, null),
    live('wE5:p1', 1, WEEK_RESETS),
    live('wE8:p1', 6, WEEK_RESETS),
    live('wE9:p1', 6, WEEK_RESETS),
    live('wEA:p1', 6, WEEK_RESETS),
  ]

  it('takes the highest live figure over three idle panes forty points above it', () => {
    expect(weekReading(FOUR_SEPTEMBER)?.percent).toBe(6)
  })

  it('names a pane that was working, and not the one painting the highest number', () => {
    expect(weekReading(FOUR_SEPTEMBER)?.from).toBe('wE8:p1')
  })

  /** The reset comes from the reading chosen, and only a payload states one. */
  it('carries the reset the chosen reading stated', () => {
    expect(weekReading(FOUR_SEPTEMBER)?.resetAt).toBe(WEEK_RESETS)
  })

  it('still takes the highest among the live ones, which errs toward refusing', () => {
    expect(weekReading([live('wE5:p1', 1), live('wE8:p1', 6)])?.percent).toBe(6)
  })

  /** Order is not the rule. With the low pane last, a rule that kept the last wins. */
  it('prefers the live reading wherever it sits in the list', () => {
    expect(weekReading([live('wE5:p1', 1), pane('wDZ:p1', 41, '2:00pm', 48)])?.percent).toBe(1)
    expect(weekReading([pane('wDZ:p1', 41, '2:00pm', 48), live('wE5:p1', 1)])?.percent).toBe(1)
  })
})

describe('the scrape rule as it stands, which is what is left when nothing was measured', () => {
  it('takes the highest scrape when no pane wrote a payload', () => {
    const read = weekReading([
      pane('wDT:p1', 41, '2:00pm', 46),
      pane('wDZ:p1', 41, '2:00pm', 48),
    ])

    expect(read?.percent).toBe(48)
  })

  /**
   * The frozen 23 August fixture carries no `instrument` at all, and absent
   * means `'scrape'` — everything read before a payload could be was read off a
   * bar. A reading with the field missing must not be mistaken for a measured
   * one, or the oldest evidence in the log would outrank the newest.
   */
  it('reads a reading with no instrument at all as a scrape', () => {
    const read = weekReading([
      pane('wOld:p1', 41, '2:00pm', 48, null, undefined),
      live('wE5:p1', 1),
    ])

    expect(read?.percent).toBe(1)
  })

  /**
   * A payload that carried no weekly figure is a measurement of the five-hour
   * window and silence about this one. Silence is not an answer to prefer over
   * a scrape's, so the fallback still runs.
   */
  it('falls back when the only live pane painted no weekly figure', () => {
    const read = weekReading([live('wE5:p1', null), pane('wDZ:p1', 41, '2:00pm', 48)])

    expect(read?.percent).toBe(48)
  })

  it('is nothing when nobody painted a weekly figure at all', () => {
    expect(weekReading([live('wE5:p1', null), pane('wDZ:p1', 41, '2:00pm', null)])).toBeNull()
  })
})
