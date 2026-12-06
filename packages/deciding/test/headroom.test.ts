import { describe, expect, it } from 'vitest'

import {
  ROLL_GRACE,
  WINDOW_CEILING_PCT,
  chosenPercent,
  freshWindow,
  headroom,
  ignoredBy,
  justRolled,
  raiseHigh,
  recordReset,
} from '../src/headroom.js'
import {
  atPoints,
  clockFace,
  costPerPoint,
  hours,
  instant,
  mins,
  paneId,
  percent,
  zone,
} from '../src/primitives.js'
import type { WindowReading } from '../src/window.js'

const EASTERN = zone('America/New_York')
const RATE = costPerPoint(0.39)

const CP1_NOW = instant(1_787_461_650_000)
const CP2_NOW = instant(1_787_464_966_000)
const CP3_NOW = instant(1_787_475_720_000)
const CP4_NOW = instant(1_787_497_694_000)

const read = (
  pane: string,
  spent: number,
  face: string,
  at: number,
  paneState: 'working' | 'idle' | 'done',
): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace(face),
  readAt: instant(at),
  source: paneId(pane),
  paneState,
})

const absent = (pane: string): WindowReading => ({ kind: 'absent', source: paneId(pane) })

describe('the ceiling', () => {
  it('defaults to eighty-five', () => {
    expect(WINDOW_CEILING_PCT).toBe(85)
  })
})

describe('with nothing to read', () => {
  it('answers unknown with no panes', () => {
    expect(headroom([], RATE, CP3_NOW, EASTERN)).toEqual({ kind: 'unknown', why: 'no-panes' })
  })

  it('answers unknown and unparseable when no pane painted a reading', () => {
    expect(headroom([absent('wA:p1'), absent('wB:p1')], RATE, CP3_NOW, EASTERN)).toEqual({
      kind: 'unknown',
      why: 'unparseable',
    })
  })

  it('answers unparseable when the face itself is not a clock face', () => {
    expect(
      headroom(
        [read('wA:p1', 40, 'resets soon', 1_787_475_600_000, 'working')],
        RATE,
        CP3_NOW,
        EASTERN,
      ),
    ).toEqual({ kind: 'unknown', why: 'unparseable' })
  })
})

describe('checkpoint 3 — one reading, painted around 02:00, read at 05:02', () => {
  const readings = [read('ledger-tour', 100, '12:00am', 1_787_475_720_000, 'idle')]

  it('discards it', () => {
    expect(headroom(readings, RATE, CP3_NOW, EASTERN).kind).toBe('unknown')
  })

  it('says the reading was stale rather than unreadable', () => {
    const h = headroom(readings, RATE, CP3_NOW, EASTERN)
    expect(h.kind === 'unknown' ? h.why : null).toBe('all-stale')
  })
})

describe('checkpoint 4 — four panes at 11:08, every face past the horizon', () => {
  const readings = [
    read('wE:p2', 100, '12:00am', 1_787_461_650_000, 'idle'),
    read('wH:p1', 18, '5:00am', 1_787_475_600_000, 'done'),
    read('wN:p1', 99, '5:00am', 1_787_475_600_000, 'done'),
    read('wP:p1', 46, '5:00am', 1_787_475_600_000, 'done'),
  ]

  it('discards all four', () => {
    expect(headroom(readings, RATE, CP4_NOW, EASTERN).kind).toBe('unknown')
  })

  it('says they were stale', () => {
    const h = headroom(readings, RATE, CP4_NOW, EASTERN)
    expect(h.kind === 'unknown' ? h.why : null).toBe('all-stale')
  })
})

describe('checkpoint 2 — 87% read at 02:02 against a 5:00am reset', () => {
  const readings = [read('wG:p1', 87, '5:00am', 1_787_464_920_000, 'working')]

  it('is full', () => {
    expect(headroom(readings, RATE, CP2_NOW, EASTERN).kind).toBe('full')
  })

  it('holds until the reset', () => {
    const h = headroom(readings, RATE, CP2_NOW, EASTERN)
    expect(h.kind === 'full' ? h.until : null).toBe(1_787_475_600_000)
  })

  it('names the pane it read', () => {
    const h = headroom(readings, RATE, CP2_NOW, EASTERN)
    expect(h.kind === 'full' ? h.from : null).toBe('wG:p1')
  })
})

describe('checkpoint 1 — 42% read at 01:07 against a 5:00am reset', () => {
  const readings = [read('wG:p1', 42, '5:00am', 1_787_461_620_000, 'working')]

  it('has room', () => {
    expect(headroom(readings, RATE, CP1_NOW, EASTERN).kind).toBe('room')
  })

  it('prices forty-three points at the measured rate', () => {
    const h = headroom(readings, RATE, CP1_NOW, EASTERN)
    expect(h.kind === 'room' ? h.dollars : null).toBeCloseTo(16.77)
  })
})

describe('choosing among current readings', () => {
  it('prefers the pane that is being repainted', () => {
    const readings = [
      read('wIdle:p1', 90, '5:00am', 1_787_464_920_000, 'idle'),
      read('wWork:p1', 40, '5:00am', 1_787_464_920_000, 'working'),
    ]
    expect(headroom(readings, RATE, CP2_NOW, EASTERN).kind).toBe('room')
  })

  it('names the working pane it preferred', () => {
    const readings = [
      read('wIdle:p1', 90, '5:00am', 1_787_464_920_000, 'idle'),
      read('wWork:p1', 40, '5:00am', 1_787_464_920_000, 'working'),
    ]
    const h = headroom(readings, RATE, CP2_NOW, EASTERN)
    expect(h.kind === 'room' ? h.from : null).toBe('wWork:p1')
  })

  it('takes the highest when none is working', () => {
    const readings = [
      read('wLow:p1', 40, '5:00am', 1_787_464_920_000, 'idle'),
      read('wHigh:p1', 90, '5:00am', 1_787_464_920_000, 'done'),
    ]
    const h = headroom(readings, RATE, CP2_NOW, EASTERN)
    expect(h.kind === 'full' ? h.from : null).toBe('wHigh:p1')
  })

  it('takes the highest working pane when several are working', () => {
    const readings = [
      read('wA:p1', 40, '5:00am', 1_787_464_920_000, 'working'),
      read('wB:p1', 70, '5:00am', 1_787_464_920_000, 'working'),
    ]
    const h = headroom(readings, RATE, CP2_NOW, EASTERN)
    expect(h.kind === 'room' ? h.from : null).toBe('wB:p1')
  })

  it('ignores a stale pane beside a current one', () => {
    const readings = [
      read('wStale:p1', 100, '12:00am', 1_787_461_650_000, 'idle'),
      read('wLive:p1', 20, '5:00am', 1_787_464_920_000, 'working'),
    ]
    const h = headroom(readings, RATE, CP2_NOW, EASTERN)
    expect(h.kind === 'room' ? h.from : null).toBe('wLive:p1')
  })
})

describe('a ceiling passed in from config', () => {
  it('is full below the default ceiling when config says so', () => {
    const readings = [read('wG:p1', 42, '5:00am', 1_787_461_620_000, 'working')]
    expect(headroom(readings, RATE, CP1_NOW, EASTERN, percent(40)).kind).toBe('full')
  })
})

/**
 * F-03 — what the discard cost, so §7 row 3 can finally be recorded.
 *
 * `window.stale_ignored` has been an `Event` member with a `reduce` arm since
 * M1 and has never had a producer. So the core discarded the frozen pane that
 * took the 23 August night — proven against the real `wE:p2` at M3-17 — and
 * wrote nothing down about having done it. These cases are what the daemon
 * appends from.
 */
describe('what headroom threw away', () => {
  it('reports the frozen pane on a night that proceeded anyway', () => {
    /** 23 August's shape: one pane frozen at 100% painting midnight, two live. */
    const readings = [
      read('wE:p2', 100, '12:00am', 1_787_461_650_000, 'idle'),
      read('wA:p1', 42, '5:00am', 1_787_461_650_000, 'working'),
      read('wB:p1', 40, '5:00am', 1_787_461_650_000, 'working'),
    ]

    const answer = headroom(readings, RATE, CP1_NOW, EASTERN)
    const ignored = ignoredBy(readings, CP1_NOW, EASTERN)

    expect(answer.kind).toBe('room')
    expect(ignored).not.toBeNull()
    expect(ignored?.readings.map((r) => r.source)).toEqual([paneId('wE:p2')])
    expect(ignored?.why).toBe('all-stale')
  })

  /** The case that matters most is the one where the run proceeds. It is still a record. */
  it('reports every reading when none survived', () => {
    const readings = [
      read('wE:p2', 100, '12:00am', 1_787_461_650_000, 'idle'),
      read('wH:p1', 18, '5:00am', 1_787_475_600_000, 'done'),
    ]

    const ignored = ignoredBy(readings, CP4_NOW, EASTERN)
    expect(ignored?.readings).toHaveLength(2)
    expect(ignored?.why).toBe('all-stale')
  })

  it('separates a status bar that changed shape from a reading that went old', () => {
    const ignored = ignoredBy([absent('wA:p1'), absent('wB:p1')], CP3_NOW, EASTERN)
    expect(ignored?.why).toBe('unparseable')
  })

  it('has nothing to say when every reading was usable', () => {
    const readings = [read('wA:p1', 42, '5:00am', 1_787_461_650_000, 'working')]
    expect(ignoredBy(readings, CP1_NOW, EASTERN)).toBeNull()
  })

  /**
   * An idle machine reads no panes on every tick. Reporting that as an ignored
   * reading would put a `window.stale_ignored` in the log every fifteen
   * seconds, which is how a real signal becomes something nobody reads.
   */
  it('says nothing when there were no panes at all', () => {
    expect(ignoredBy([], CP3_NOW, EASTERN)).toBeNull()
    expect(headroom([], RATE, CP3_NOW, EASTERN)).toEqual({ kind: 'unknown', why: 'no-panes' })
  })

  /** The two exports read one rule, so a `why` can never disagree with the answer. */
  it('agrees with headroom about why', () => {
    const readings = [read('wE:p2', 100, '12:00am', 1_787_461_650_000, 'idle')]
    const answer = headroom(readings, RATE, CP4_NOW, EASTERN)
    const ignored = ignoredBy(readings, CP4_NOW, EASTERN)

    expect(answer.kind).toBe('unknown')
    if (answer.kind !== 'unknown') throw new Error('unreachable')
    expect(ignored?.why).toBe(answer.why)
  })
})

/**
 * `2026-09-12-midnight`, read off its log. At 03:13:09 `wM7:p1` was working at
 * 90% and the desk `wC:p1` was done, still painting the 64% it last saw at
 * 01:50. At 03:13:27 `wM7:p1` had gone and the desk was the only reading. The
 * queue-empty prompt at 03:13:42 offered $79.02; the run held at 95% at 03:31.
 */
describe('a figure a working pane already painted — 12 September', () => {
  const RESET = instant(1_789_201_200_000) // 08:20Z, the 4:20am face
  const BUSY = Date.UTC(2026, 8, 12, 7, 13, 9)
  const LEFT = Date.UTC(2026, 8, 12, 7, 13, 27)
  const ASKED = instant(Date.UTC(2026, 8, 12, 7, 13, 42))
  const NIGHT = costPerPoint(2.549)
  const CEILING = percent(95)

  const desk = (at: number): WindowReading => read('wC:p1', 64, '4:20am', at, 'done')
  const high = raiseHigh(
    null,
    [desk(BUSY), read('wM7:p1', 90, '4:20am', BUSY, 'working')],
    instant(BUSY),
    EASTERN,
  )

  it('records what the working pane painted and nothing the finished one did', () => {
    expect(high).toEqual({ percent: 90, until: RESET, from: paneId('wM7:p1') })
  })

  it('offered $79.02 without it, which is the defect', () => {
    const h = headroom([desk(LEFT)], NIGHT, ASKED, EASTERN, CEILING)
    expect(h.kind === 'room' ? h.dollars : null).toBeCloseTo(79.02)
  })

  it('does not let the pane left behind make room appear', () => {
    const h = headroom([desk(LEFT)], NIGHT, ASKED, EASTERN, CEILING, high)
    expect(h.kind === 'room' ? h.dollars : null).toBeCloseTo(12.745)
    expect(h.kind === 'room' ? h.from : null).toBe('wM7:p1')
    expect(h.kind === 'room' ? h.until : null).toBe(RESET)
  })

  it('is full once a working pane has reached the ceiling, whatever is left to read', () => {
    const at95 = raiseHigh(
      high,
      [read('wM8:p1', 95, '4:20am', LEFT, 'working')],
      instant(LEFT),
      EASTERN,
    )
    expect(headroom([desk(LEFT)], NIGHT, ASKED, EASTERN, CEILING, at95).kind).toBe('full')
  })

  it('keeps the floor when a working pane reads below it', () => {
    const lagging = [read('wM9:p1', 88, '4:20am', LEFT, 'working')]
    expect(raiseHigh(high, lagging, instant(LEFT), EASTERN)).toEqual(high)

    const h = headroom(lagging, NIGHT, ASKED, EASTERN, CEILING, high)
    expect(h.kind === 'room' ? h.dollars : null).toBeCloseTo(12.745)
  })

  it('is not raised by an idle or finished pane, however high it reads', () => {
    const frozen = [
      read('wIdle:p1', 99, '4:20am', BUSY, 'idle'),
      read('wDone:p1', 98, '4:20am', BUSY, 'done'),
    ]
    expect(raiseHigh(null, frozen, instant(BUSY), EASTERN)).toBeNull()
  })

  it('ends at the reset it belongs to', () => {
    const after = instant(1_789_201_260_000) // 04:21, a minute into the next window
    const fresh = [read('wMA:p1', 1, '9:20am', after, 'working')]

    const h = headroom(fresh, NIGHT, after, EASTERN, CEILING, high)
    expect(h.kind === 'room' ? h.dollars : null).toBeCloseTo(239.606)
    expect(raiseHigh(high, fresh, after, EASTERN)?.from).toBe('wMA:p1')
  })

  it('gives calibration the figure it gives the arithmetic', () => {
    expect(chosenPercent([desk(LEFT)], ASKED, EASTERN, high)).toBe(90)
    expect(chosenPercent([desk(LEFT)], ASKED, EASTERN)).toBe(64)
  })

  it('does not turn an unreadable window into an answer', () => {
    expect(headroom([absent('wC:p1')], NIGHT, ASKED, EASTERN, CEILING, high)).toEqual({
      kind: 'unknown',
      why: 'unparseable',
    })
  })
})

/**
 * `2026-09-14-midnight`, read off its log. At 04:57:16 `wP5:p1` was working at
 * 76% against a 5:00am face. From 05:00:04 every pane was blank, and the first
 * to paint again was the desk at 05:02:44, with `5h 0% →10:00am`.
 */
describe('the reset the run last read — 14 September', () => {
  const FIVE = instant(Date.UTC(2026, 8, 14, 9, 0, 0))
  const BEFORE = Date.UTC(2026, 8, 14, 8, 57, 16)
  const BLANK = Date.UTC(2026, 8, 14, 9, 0, 4)
  const BACK = Date.UTC(2026, 8, 14, 9, 2, 44)
  const TEN = instant(Date.UTC(2026, 8, 14, 14, 0, 0))

  const before = recordReset(
    null,
    [
      read('wC:p1', 72, '5:00am', BEFORE, 'done'),
      read('wP5:p1', 76, '5:00am', BEFORE, 'working'),
    ],
    instant(BEFORE),
    EASTERN,
  )
  const blank = recordReset(
    before,
    [absent('wC:p1'), absent('wP5:p1')],
    instant(BLANK),
    EASTERN,
  )

  it('is the reset the chosen reading names', () => {
    expect(before).toBe(FIVE)
  })

  it('is kept through a read that chose nothing', () => {
    expect(blank).toBe(FIVE)
  })

  it('moves to the next window when a pane paints it', () => {
    const back = [read('wC:p1', 0, '10:00am', BACK, 'working'), absent('wP5:p1')]
    expect(recordReset(blank, back, instant(BACK), EASTERN)).toBe(TEN)
  })

  it('is nothing until a reading names one', () => {
    expect(recordReset(null, [absent('wC:p1')], instant(BLANK), EASTERN)).toBeNull()
  })

  /** `wP5:p1` was working across the roll, in one long command. */
  const ACROSS = [instant(Date.UTC(2026, 8, 14, 8, 20, 0))]

  it('has just rolled through the blank minutes', () => {
    expect(justRolled(blank, instant(BLANK), ACROSS)).toBe(true)
    expect(justRolled(blank, instant(BACK), ACROSS)).toBe(true)
  })

  it('has not rolled before the reset', () => {
    expect(justRolled(before, instant(BEFORE), ACROSS)).toBe(false)
  })

  it('has not just rolled once the grace is over', () => {
    expect(justRolled(FIVE, instant(FIVE + ROLL_GRACE), ACROSS)).toBe(true)
    expect(justRolled(FIVE, instant(FIVE + ROLL_GRACE + 1), ACROSS)).toBe(false)
  })

  it('has not rolled when no reset was ever read', () => {
    expect(justRolled(null, instant(BLANK), ACROSS)).toBe(false)
    expect(justRolled(null, instant(BLANK), [])).toBe(false)
  })
})

/**
 * `2026-09-25-midnight`. The window reset at 4:30 AM with no Claude row
 * running; the one row running was `zai-recap-test-section`, whose pane
 * paints no Claude `5h` segment. The fault raised at 4:35:08 and escalated at
 * 4:38:10.
 */
describe('a roll no Claude agent was running through — 25 September', () => {
  const RESET = instant(Date.UTC(2026, 8, 25, 8, 30, 0))
  const FAULTED = instant(Date.UTC(2026, 8, 25, 8, 35, 8))

  it('holds while no Claude row runs, however long the bar stays blank', () => {
    expect(justRolled(RESET, FAULTED, [])).toBe(true)
    expect(justRolled(RESET, instant(RESET + hours(3)), [])).toBe(true)
  })

  it('runs the grace from the first Claude start after the reset', () => {
    const started = instant(RESET + hours(1))
    expect(justRolled(RESET, instant(started + ROLL_GRACE), [started])).toBe(true)
    expect(justRolled(RESET, instant(started + ROLL_GRACE + 1), [started])).toBe(false)
  })

  it('runs it from the earliest of several', () => {
    const first = instant(RESET + hours(1))
    const second = instant(RESET + hours(1) + mins(4))
    expect(justRolled(RESET, instant(first + ROLL_GRACE + 1), [second, first])).toBe(false)
  })

  it('runs it from the reset for a row that was running across it', () => {
    const across = instant(RESET - mins(40))
    const after = instant(RESET + mins(2))
    expect(justRolled(RESET, instant(RESET + ROLL_GRACE + 1), [after, across])).toBe(false)
  })

  it('still has not rolled before the reset', () => {
    expect(justRolled(RESET, instant(RESET - 1), [])).toBe(false)
  })

  describe('reads the window it held as a fresh one', () => {
    const fresh = freshWindow(paneId('w14T:p1'), RATE, FAULTED, percent(95))

    it('is room for the whole ceiling', () => {
      expect(fresh).toEqual({
        kind: 'room',
        dollars: atPoints(percent(95), RATE),
        until: instant(FAULTED + hours(5)),
        from: paneId('w14T:p1'),
        afterReset: atPoints(percent(95), RATE),
        toExhaustion: atPoints(percent(100), RATE),
      })
    })

    it('holds back the default ceiling when none is given', () => {
      const plain = freshWindow(paneId('w14T:p1'), RATE, FAULTED)
      expect(plain.kind === 'room' ? plain.dollars : null).toBe(
        atPoints(WINDOW_CEILING_PCT, RATE),
      )
    })
  })
})
