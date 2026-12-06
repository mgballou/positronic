import { describe, expect, it } from 'vitest'

import { claudePoolPercent, decide } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WeekPlan } from '../src/week.js'

const NOW: Instant = instant(1_787_461_650_000)
const STARTED: Instant = instant(1_787_458_020_000)
const DEADLINE: Instant = instant(1_787_486_400_000)

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const MARATHON = taskId('a-task-with-hours-of-backstop-left')
const marathon: Task = {
  id: MARATHON,
  budget: dollars(12),
  minutes: mins(720),
  lock: null,
  brief: 'queue/briefs/x.md',
}
const PANE = paneId('wM:p1')

const run = (over: Partial<RunState>): RunState => ({ ...EMPTY_RUN_STATE(SEED), ...over })

const quietRun = (over: Partial<RunState> = {}): RunState =>
  run({
    phase: 'dispatching',
    queue: [marathon],
    started: [MARATHON],
    startedAt: STARTED,
    running: [{ task: marathon, pane: PANE, since: STARTED }],
    ...over,
  })

const kinds = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.map((c) => c.kind)

describe('a running task gone quiet inside its backstop', () => {
  it('is nudged once idleSpan passes with no signal', () => {
    expect(decide(quietRun(), NOW).commands).toContainEqual({
      kind: 'nudge',
      task: MARATHON,
      attempt: 1,
    })
  })

  it('is let go after the nudge goes unanswered for idleSpan', () => {
    const nudged = quietRun({ nudged: [{ task: MARATHON, at: instant(NOW - mins(25)) }] })
    expect(decide(nudged, NOW).commands).toContainEqual({
      kind: 'abandon',
      task: MARATHON,
      why: 'quiet-after-nudge',
    })
  })

  it('is continued in place once a usage-limit hold has lifted and the continue is owed', () => {
    const limited = quietRun({
      limited: [{ task: MARATHON, until: instant(NOW - mins(1)), owed: true }],
    })
    expect(decide(limited, NOW).commands).toContainEqual({
      kind: 'continue',
      task: MARATHON,
      pane: PANE,
    })
  })

  it('is left alone while a usage-limit hold stands', () => {
    const limited = quietRun({
      limited: [{ task: MARATHON, until: instant(NOW + mins(30)), owed: true }],
    })
    expect(kinds(limited)).not.toContain('nudge')
    expect(kinds(limited)).not.toContain('abandon')
  })
})

const prompts = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

const idle: Task = { ...marathon, id: taskId('the-next-row'), minutes: mins(30) }

describe('a machine that slept through the tick', () => {
  const asleep = (slept: number | null): RunState =>
    run({ phase: 'dispatching', queue: [idle], sleptThrough: slept === null ? null : mins(slept) })

  it('reads a recorded sleep longer than the tick as a stalled loop', () => {
    expect(decide(asleep(90), NOW).phase).toBe('recovering')
    expect(prompts(asleep(90))).toEqual(['loop-stalled'])
  })

  it('reads a recorded sleep inside the tick as ordinary', () => {
    expect(decide(asleep(5), NOW).phase).not.toBe('recovering')
  })
})

describe('a blocked fault whose task has since moved on', () => {
  const RAISED: Instant = instant(NOW - mins(40))
  const blocked = {
    kind: 'agent-blocked',
    agent: String(MARATHON),
    detail: 'it started into a dialog and is waiting for an answer',
    dialog: '1. Update now\n2. Skip',
  } as const

  const degraded = (over: Partial<RunState>): RunState =>
    run({
      phase: 'degraded',
      queue: [marathon],
      started: [MARATHON],
      fault: { fault: blocked, since: RAISED, attempts: [] },
      ...over,
    })

  const clearedWhy = (state: RunState): string | undefined => {
    const cleared = decide(state, NOW).events.find((e) => e.kind === 'fault.cleared')
    return cleared?.kind === 'fault.cleared' ? cleared.why : undefined
  }

  it('clears when the pane was resumed after the limit lifted', () => {
    const state = degraded({ resumed: [{ task: MARATHON, pane: PANE, at: instant(RAISED + 1000) }] })
    expect(clearedWhy(state)).toContain('was resumed on')
  })

  it('ignores a resume that came before the fault was raised', () => {
    const state = degraded({ resumed: [{ task: MARATHON, pane: PANE, at: instant(RAISED - 1000) }] })
    expect(clearedWhy(state)).toBeUndefined()
  })

  it('clears on a sentinel, and names the outcome when it carries one', () => {
    const state = degraded({
      sentinels: [{ task: MARATHON, seenAt: NOW, outcome: 'shipped' }],
    })
    expect(clearedWhy(state)).toContain('wrote its sentinel (shipped)')
  })

  it('clears on a sentinel that carries no outcome without naming one', () => {
    const state = degraded({
      sentinels: [{ task: MARATHON, seenAt: NOW }],
    })
    expect(clearedWhy(state)).toContain('wrote its sentinel after it was found blocked')
  })

  it('does not clear on a sentinel that could not be read', () => {
    const state = degraded({
      sentinels: [
        { task: MARATHON, seenAt: NOW, unreadable: 'no outcome' },
      ],
    })
    expect(clearedWhy(state)).toBeUndefined()
  })
})

describe('a publish the last owner began and never heard back from', () => {
  const PUBLISHED_AT: Instant = instant(NOW - mins(3))
  const reporting = (over: Partial<RunState>): RunState =>
    run({
      phase: 'reporting',
      queue: [],
      startedAt: STARTED,
      publishing: { kind: 'midnight', at: PUBLISHED_AT, interrupted: true },
      ...over,
    })

  it('waits inside recapWait', () => {
    const decided = decide(reporting({}), NOW)
    expect(decided.phase).toBe('reporting')
    expect(decided.commands).toEqual([])
  })

  it('ends undelivered once recapWait has passed, with no ask counted', () => {
    const late = instant(PUBLISHED_AT + mins(11))
    const decided = decide(reporting({}), late)
    expect(decided.phase).toBe('idle')
    expect(decided.events).toContainEqual(
      expect.objectContaining({ kind: 'recap.undelivered', recap: 'midnight', attempts: 0 }),
    )
  })

  it('counts the build-recap asks it made', () => {
    const late = instant(PUBLISHED_AT + mins(11))
    const asked = reporting({
      asked: { 'build-recap': { asks: 2, landed: 0 } } as RunState['asked'],
    })
    expect(decide(asked, late).events).toContainEqual(
      expect.objectContaining({ kind: 'recap.undelivered', attempts: 2 }),
    )
  })

  it('publishes afresh when the earlier publish was not interrupted', () => {
    const fresh = reporting({ publishing: { kind: 'midnight', at: PUBLISHED_AT, interrupted: false } })
    expect(decide(fresh, NOW).commands.map((c) => c.kind)).toContain('publish')
  })
})

describe('a run past its maximum life', () => {
  const DAY_AND_A_HALF = instant(STARTED + mins(36 * 60))

  it('falls back to the unbounded life when the cutoff was behind it at the start', () => {
    const dead = run({
      phase: 'settling',
      startedAt: STARTED,
      deadline: instant(STARTED - mins(60)),
    })
    const said = decide(dead, DAY_AND_A_HALF).events.find((e) => e.kind === 'run.overran')
    expect(said).toMatchObject({ kind: 'run.overran', limit: mins(24 * 60) })
  })

  it('names the fault standing when it gave up', () => {
    const faulted = run({
      phase: 'degraded',
      startedAt: STARTED,
      deadline: instant(STARTED + mins(60)),
      fault: {
        fault: { kind: 'harness-unreachable', detail: 'down' },
        since: STARTED,
        attempts: [],
      },
    })
    const said = decide(faulted, DAY_AND_A_HALF).events.find((e) => e.kind === 'run.overran')
    expect(said).toMatchObject({ fault: 'harness-unreachable' })
  })
})

const WEEK: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/** Thursday 3 September 2026, 07:00 New York — day 3, which opened at 05:00. */
const DAY3: Instant = instant(Date.UTC(2026, 8, 3, 11, 0))
const BEFORE_OPENING: Instant = instant(Date.UTC(2026, 8, 3, 8, 30))
const WEEK_PANE = paneId('wG:p1')

const weekRead = (spent: number, readAt: Instant) => ({
  percent: percent(spent),
  from: WEEK_PANE,
  readAt,
  resetAt: null,
})

const weekRun = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE({ ...SEED, week: WEEK, deadline: instant(Date.UTC(2026, 8, 3, 20, 0)) }),
  phase: 'dispatching',
  queue: [idle],
  startedAt: instant(DAY3 - mins(30)),
  readings: [
    {
      kind: 'reading',
      percent: percent(20),
      resetFace: clockFace('11:00am'),
      weekPercent: null,
      readAt: DAY3,
      source: WEEK_PANE,
      paneState: 'working',
    },
  ],
  ...over,
})

const daysOver = (state: RunState) =>
  decide(state, DAY3).events.flatMap((e) => (e.kind === 'week.day_over' ? [e] : []))

describe('the day a week reading opened', () => {
  it('is the newest reading from before the day opened, whatever order they were read in', () => {
    const state = weekRun({
      week: weekRead(41, DAY3),
      weekReads: [
        weekRead(25, BEFORE_OPENING),
        weekRead(5, instant(BEFORE_OPENING - mins(60))),
        weekRead(41, DAY3),
      ],
    })
    expect(daysOver(state)[0]?.spentPct).toBeCloseTo(16, 6)
  })

  it('says nothing when no reading predates the opening', () => {
    expect(daysOver(weekRun({ week: weekRead(41, DAY3), weekReads: [weekRead(41, DAY3)] }))).toEqual(
      [],
    )
  })
})

describe('claudePoolPercent', () => {
  const standing = (spent: number, over: Partial<RunState> = {}): RunState =>
    weekRun({
      week: weekRead(spent, DAY3),
      ...over,
    })

  it('is the five-hour figure when it is the higher', () => {
    expect(claudePoolPercent(percent(90), standing(5), DAY3, 95)).toBe(90)
  })

  it('reads a week with no cap left as spent', () => {
    const none = standing(5, {
      weekRole: 'day',
      weekAtStart: weekRead(0, BEFORE_OPENING),
      weekPlan: { ...WEEK, noonDailyPct: 0 },
    })
    expect(claudePoolPercent(null, none, DAY3, 95)).toBe(100)
  })
})

describe('a row held at claim', () => {
  const heldRow = {
    task: idle.id,
    cwd: '/work',
    file: 'queue/x.md',
    why: 'waits on a branch',
  }

  it('is not proposed while its hold stands', () => {
    const state = run({ phase: 'dispatching', queue: [idle], heldRows: [heldRow] })
    expect(kinds(state)).not.toContain('start-task')
  })

  it('is proposed once the hold lifts', () => {
    const state = run({ phase: 'dispatching', queue: [idle], heldRows: [] })
    expect(kinds(state)).toContain('start-task')
  })
})

describe('a row held for disk', () => {
  const held = { task: idle.id, cwd: '/work', file: '/work', why: 'disk-low' }
  const seed = (over: Partial<RunSeed>): RunSeed => ({ ...SEED, ...over })
  const armedRun = (over: Partial<RunState> = {}, over2: Partial<RunSeed> = {}): RunState =>
    ({ ...EMPTY_RUN_STATE(seed(over2)), phase: 'armed', queue: [idle], heldRows: [held], ...over })

  it('keeps a run that may not refill armed while the row can still finish', () => {
    expect(decide(armedRun(), NOW).phase).toBe('armed')
  })

  it('does not keep the run past a deadline the row cannot meet', () => {
    const late = armedRun({}, { deadline: instant(NOW + mins(1)) })
    expect(decide(late, NOW).phase).toBe('reporting') // the held row is reported, not dropped
  })

  it('does not keep a stopped run', () => {
    const stopped = armedRun({ stopped: { at: NOW, by: { kind: 'core', rule: ruleId('he-said-stop') } } })
    expect(decide(stopped, NOW).phase).not.toBe('armed')
  })

  it('leaves a refilling lane to ask for work in feed-queue', () => {
    const refilling = armedRun({}, { refill: true })
    expect(decide(refilling, NOW).phase).toBe('feed-queue')
  })

  it('keeps a feed-queue run that cannot refill open instead of reporting', () => {
    expect(decide(armedRun({ phase: 'feed-queue' }), NOW).phase).toBe('feed-queue')
  })

  it('ignores a hold that is not for disk', () => {
    const trust = armedRun({ heldRows: [{ ...held, why: 'waits on a branch' }] })
    expect(decide(trust, NOW).phase).not.toBe('armed')
  })
})

describe('a queue file the run has not read yet', () => {
  const unread = [{ file: 'queue/late.md', why: 'not yet read' }]

  it('keeps a run that may not refill dispatching, waiting for its rows', () => {
    const state = run({ phase: 'dispatching', queue: [], unreadFiles: unread })
    expect(decide(state, NOW).phase).toBe('dispatching')
  })

  it('does not hold a run whose queue has closed', () => {
    const state = run({ phase: 'dispatching', queue: [], unreadFiles: unread, stopped: { at: NOW, by: { kind: 'core', rule: ruleId('he-said-stop') } },
    })
    expect(decide(state, NOW).phase).not.toBe('dispatching')
  })
})
