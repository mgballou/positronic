/**
 * **An override that names a line: `override-week --pct 85`.**
 *
 * His ruling of 3 October, 2:04 PM: *Claude runs to 85% tonight.* The override
 * was on or off, so it could lift the week's pace or leave it, and nothing in
 * between. The desk held 85% by hand, moving every row off the Claude pool.
 *
 * With a line the override lifts the day's share and holds the week to the
 * line in its place. A row is admitted while the week stands below it and
 * refused at it. A bare override is still the full lift.
 *
 * Ported from the legacy engine. The seed case is left
 * out: a Positronic lane setting carries no line, so the line comes only from
 * `week.override_set`, sent to a live run or armed ahead of its claim.
 */

import { describe, expect, it } from 'vitest'

import { claudePoolPercent, decide } from '../src/decide.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import { codexPoolReading } from '../src/pool-budget.js'
import type { PoolWindowRead, ReaderShareTerms } from '../src/pool-reader.js'
import { readerPoolReading } from '../src/pool-reader.js'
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
  spentShare,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WeekPlan } from '../src/week.js'
import { DEFAULT_WEEK_PLAN } from '../src/week.js'
import type { WindowReading } from '../src/window.js'

const WEEK: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/** Wednesday 2 September 2026, 06:00 New York — day 2; the night cap is 28.57%. */
const NOW: Instant = instant(Date.UTC(2026, 8, 2, 10, 0))

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(Date.UTC(2026, 8, 2, 20, 0)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  week: WEEK,
}

const PANE = paneId('wG:p1')

const READING: WindowReading = {
  kind: 'reading',
  percent: percent(20),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
}

const task: Task = {
  id: taskId('alpha'),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
}

const LINE = percent(85)

/** A run whose week stands at `spent` — every figure here is far past day 2's 28.57%. */
const run = (spent: number, over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  startedAt: instant(NOW - mins(30)),
  queue: [task],
  readings: [READING],
  week: { percent: percent(spent), from: PANE, readAt: NOW, resetAt: null },
  ...over,
})

const atLine = (spent: number): RunState =>
  run(spent, { weekOverride: true, weekOverridePct: LINE })

const startsIn = (state: RunState): readonly string[] =>
  decide(state, NOW)
    .commands.filter((c) => c.kind === 'start-task')
    .map((c) => String(c.task))

describe('an 85% override, at admission', () => {
  it('admits a row while the week stands below the line', () => {
    expect(startsIn(atLine(80))).toEqual(['alpha'])
  })

  it('refuses a row once the week reaches the line', () => {
    expect(startsIn(atLine(85))).toEqual([])
  })

  it('refuses a row with the week above the line', () => {
    expect(startsIn(atLine(90))).toEqual([])
  })

  it('names the week cap as what held it', () => {
    const refused = decide(atLine(90), NOW).events.find((e) => e.kind === 'run.no_room')
    expect(refused?.kind === 'run.no_room' && refused.why).toBe('week-cap-reached')
  })

  /** The line replaces the day's share; it does not add to it. 80% is far past day 2's 28.57%. */
  it('lifts the day share it replaces', () => {
    expect(startsIn(run(80))).toEqual([])
    expect(startsIn(atLine(80))).toEqual(['alpha'])
  })

  it('leaves a bare override as the full lift', () => {
    expect(startsIn(run(99, { weekOverride: true }))).toEqual(['alpha'])
  })

  it('still lets the five-hour window hold a row below the line', () => {
    const full: WindowReading = { ...READING, percent: percent(96) }
    expect(
      startsIn(run(80, { weekOverride: true, weekOverridePct: LINE, readings: [full] })),
    ).toEqual([])
  })
})

describe("an 85% override, on the claude pool's meter", () => {
  it('reads below the ceiling while the week is below the line', () => {
    expect(claudePoolPercent(percent(10), atLine(80), NOW, 95)).toBeLessThan(95)
  })

  it('reads the ceiling once the week reaches the line', () => {
    expect(claudePoolPercent(percent(10), atLine(85), NOW, 95)).toBeGreaterThanOrEqual(95)
  })

  it('leaves the week out for a bare override, as before', () => {
    expect(claudePoolPercent(percent(10), run(85, { weekOverride: true }), NOW, 95)).toBe(10)
  })
})

describe('an 85% override, on a paced pool', () => {
  const DAY = 24 * 60 * 60 * 1000
  /** Day 2 of a week that opened a day and an hour ago. */
  const read = (week: number): PoolWindowRead => ({
    fiveHour: spentShare(5),
    week: spentShare(week),
    weekResetsAt: instant(NOW + 6 * DAY - 60 * 60 * 1000),
  })
  const terms: ReaderShareTerms = {
    anchor: NOW,
    plan: DEFAULT_WEEK_PLAN,
    ceiling: percent(95),
    override: true,
    overridePct: LINE,
  }

  it('admits a reader pool below the line and holds it at the line', () => {
    expect(readerPoolReading(read(80), NOW, terms, 95).percent).toBeLessThan(95)
    const at = readerPoolReading(read(86), NOW, terms, 95)
    expect(at.percent).toBeGreaterThanOrEqual(95)
    expect(at.held).toBe('override')
  })

  it('admits a Codex pool below the line and holds it at the line', () => {
    const codex = (week: number) =>
      codexPoolReading(
        { percent: week, week, weekResetsAt: read(week).weekResetsAt },
        NOW,
        terms,
        95,
      )
    expect(codex(80).percent).toBeLessThan(95)
    expect(codex(86).percent).toBeGreaterThanOrEqual(95)
    expect(codex(86).held).toBe('override')
  })

  it('leaves a bare override as the full lift', () => {
    const bare = { ...terms, overridePct: null }
    expect(readerPoolReading(read(86), NOW, bare, 95).percent).toBe(86)
  })

  it('gives a pool paced none no line term', () => {
    const unpaced = { ...terms, pace: 'none' as const }
    expect(readerPoolReading(read(86), NOW, unpaced, 95).held).toBe('week')
  })

  it('reads nothing of the line while the override is off', () => {
    const off = { ...terms, override: false }
    expect(readerPoolReading(read(20), NOW, off, 95).held).toBe('day-share')
  })
})

describe('the line on the record', () => {
  let seq = 0
  const setting = (on: boolean, pct?: number): Event => {
    seq += 1
    return {
      id: eventId(String(seq).padStart(12, '0')),
      at: NOW,
      kind: 'week.override_set',
      on,
      ...(pct === undefined ? {} : { pct: percent(pct) }),
      origin: { kind: 'human', via: 'cli' },
      causedBy: null,
    }
  }

  it('is null for a run that was never overridden', () => {
    expect(EMPTY_RUN_STATE(SEED).weekOverridePct).toBeNull()
  })

  it('folds the line an override names', () => {
    expect(replay([setting(true, 85)], EMPTY_RUN_STATE(SEED)).weekOverridePct).toBe(85)
  })

  it('is cleared by a bare override, which is the full lift', () => {
    expect(
      replay([setting(true, 85), setting(true)], EMPTY_RUN_STATE(SEED)).weekOverridePct,
    ).toBe(null)
  })

  it('is cleared when the cap is put back', () => {
    const state = replay([setting(true, 85), setting(false)], EMPTY_RUN_STATE(SEED))
    expect(state.weekOverride).toBe(false)
    expect(state.weekOverridePct).toBeNull()
  })

  it('stops a run that was running under a bare override', () => {
    const state = replay([setting(true), setting(true, 85)], run(90))
    expect(startsIn(state)).toEqual([])
  })
})
