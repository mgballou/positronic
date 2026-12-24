/**
 * Adversarial — per-pool budgets at admission.
 *
 * The config these tests use is the live one's shape (`assistant.config.json`
 * in the agent repo, 24 September 2026): every pool carries a `window` budget
 * at 95, `codex-luna` / `codex-heavy` / `codex-astra` are children of `codex`,
 * and `research` rows run Codex first with Claude behind it.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../../src/decide.js'
import type { Event, RunSeed, RunState } from '../../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../../src/event.js'
import type { PoolBudgetReading } from '../../src/pool-budget.js'
import type { Instant } from '../../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
  spentShare,
} from '../../src/primitives.js'
import type { Task } from '../../src/queue.js'
import type { WeekPlan } from '../../src/week.js'
import type { WindowReading } from '../../src/window.js'

const ZONE = zone('America/New_York')

const WEEK: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

/** Wednesday 2 September 2026, 06:00 New York — day 2; night cap is 28.57%. */
const NOW: Instant = instant(Date.UTC(2026, 8, 2, 10, 0))
const DEADLINE: Instant = instant(Date.UTC(2026, 8, 2, 20, 0))
const STARTED: Instant = instant(Date.UTC(2026, 8, 2, 9, 30))
const PANE = paneId('wG:p1')

const metered = { shape: 'window', ceilingPct: 95 } as const

/** The live pools table, shape for shape. */
const POOLS = {
  claude: { concurrency: 3, budget: metered },
  codex: { concurrency: 3, budget: metered },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
  'codex-heavy': { concurrency: 1, parent: 'codex', budget: metered },
  'codex-astra': { concurrency: 1, parent: 'codex', budget: metered },
  gateway: { concurrency: 1, budget: { shape: 'seat' } },
} as const

const TASK_AGENTS = {
  default: {},
  byClass: {
    research: [
      { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna', waitMinutes: 15 },
      { model: 'claude-sonnet-5', pool: 'claude' },
    ],
    code: [
      { model: 'claude-opus-5-5[1m]', pool: 'claude', waitMinutes: 8 },
      { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' },
    ],
    probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
  },
} as const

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
  taskKind: 'claude',
  taskAgents: TASK_AGENTS as never,
  pools: POOLS,
}

const readingAt = (spent: number, readAt: Instant): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt,
  source: PANE,
  paneState: 'working',
})

const week = (percentSpent: number, readAt: Instant = NOW) => ({
  percent: percent(percentSpent),
  from: PANE,
  readAt,
  resetAt: null,
})

const row = (id: string, cls: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
  class: cls,
})

const win = (p: number): PoolBudgetReading => ({ shape: 'window', percent: spentShare(p) })

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: [readingAt(20, NOW)],
  startedAt: STARTED,
  ...over,
})

const startsIn = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : []))

/* ---------------------------------------------------------------------------
 * 1. The Claude pool's meter is the five-hour figure, and the Claude week
 *    yields to it — so no row bound for Claude is ever held to the week.
 * ------------------------------------------------------------------------- */

describe('a Claude-bound row, every pool metered, the Claude week past its cap', () => {
  /**
   * `emitPoolBudgetReads` feeds the `claude` pool `chosenPercent(readings)` —
   * the five-hour figure. So the only per-pool meter a Claude row meets is the
   * five-hour one, and `poolBudgetsGovern` turns the week cap off for it.
   */
  const claudeReadings: Record<string, PoolBudgetReading> = { claude: win(20) }

  it('is refused at the night cap (30% > day two 28.57%), as it is with no pools', () => {
    const state = run({
      queue: [row('probe-row', 'probe')],
      week: week(30),
      poolReadings: claudeReadings,
    })
    expect(startsIn(state)).toEqual([])
  })

  it('is refused when the Claude week is spent to 100%', () => {
    const state = run({
      queue: [row('probe-row', 'probe')],
      week: week(100),
      poolReadings: claudeReadings,
    })
    expect(startsIn(state)).toEqual([])
  })

  /**
   * The protection week-cap.test.ts pins as "the noon lane cannot starve the
   * night": a day lane that began at 3% stops at 5.6%. With per-pool budgets
   * configured it no longer stops at all.
   */
  it('stops the day lane at its own daily budget', () => {
    const state: RunState = {
      ...EMPTY_RUN_STATE({ ...SEED, weekRole: 'day' }),
      phase: 'dispatching',
      queue: [row('probe-row', 'probe')],
      readings: [readingAt(20, NOW)],
      startedAt: STARTED,
      weekAtStart: week(3, STARTED),
      week: week(6),
      poolReadings: claudeReadings,
    }
    expect(startsIn(state)).toEqual([])
  })
})

/* ---------------------------------------------------------------------------
 * 2. A spent first runner does not fall to the second — the chain walks
 *    capacity and faults, and the budget is checked after the walk.
 * ------------------------------------------------------------------------- */

describe('a research row whose Codex pool is spent, Claude with room', () => {
  const spentCodex: Record<string, PoolBudgetReading> = {
    codex: win(96),
    'codex-luna': win(96),
    claude: win(20),
  }

  it('starts on Claude at some point in the next two hours', () => {
    let state = run({ queue: [row('research-row', 'research')], poolReadings: spentCodex })
    const started: string[] = []
    for (let m = 0; m <= 120 && started.length === 0; m += 1) {
      const now = instant(NOW + m * 60_000)
      state = { ...state, readings: [readingAt(20, now)] }
      const out = decide(state, now)
      for (const c of out.commands) if (c.kind === 'start-task') started.push(String(c.task))
      state = replay(out.events as unknown as readonly Event[], state)
    }
    expect(started).toEqual(['research-row'])
  })

  it('is not refused pool-budget-reached while the next runner has room', () => {
    const out = decide(
      run({ queue: [row('research-row', 'research')], poolReadings: spentCodex }),
      NOW,
    )
    const why = out.events.flatMap((e) => (e.kind === 'run.no_room' ? [e.why] : []))
    expect(why).not.toContain('pool-budget-reached')
  })
})

/* ---------------------------------------------------------------------------
 * 3. A parent's budget is an outer limit in `underfilledPools` but not at
 *    admission.
 * ------------------------------------------------------------------------- */

describe('a child pool with no budget of its own, inside a spent parent', () => {
  const PARENT_ONLY = {
    claude: { concurrency: 3, budget: metered },
    codex: { concurrency: 3, budget: metered },
    'codex-luna': { concurrency: 3, parent: 'codex' },
  } as const

  const codexOnly = {
    default: {},
    byClass: { luna: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' } },
  } as const

  it('does not start a row on the child while the parent is at 96%', () => {
    const state: RunState = {
      ...run({ queue: [row('luna-row', 'luna')] }),
      pools: PARENT_ONLY,
      taskAgents: codexOnly,
      poolReadings: { codex: win(96), claude: win(20) },
    }
    expect(startsIn(state)).toEqual([])
  })

  it('does not start a row on a child with its own room while the parent is spent', () => {
    const state: RunState = {
      ...run({ queue: [row('luna-row', 'luna')] }),
      taskAgents: codexOnly,
      poolReadings: { codex: win(96), 'codex-luna': win(40), claude: win(20) },
    }
    expect(startsIn(state)).toEqual([])
  })
})

/* ---------------------------------------------------------------------------
 * 4. The boundary. At the ceiling is over; a hair under is room.
 * ------------------------------------------------------------------------- */

describe('the ceiling boundary for a pool', () => {
  const at = (p: number): readonly string[] =>
    startsIn(
      run({
        queue: [row('luna-row', 'research')],
        poolReadings: { codex: win(p), 'codex-luna': win(p), claude: win(p) },
      }),
    )

  it('starts at 94.9999', () => {
    expect(at(94.9999)).toEqual(['luna-row'])
  })

  it('does not start at exactly 95 on any pool', () => {
    expect(at(95)).toEqual([])
  })
})

/* ---------------------------------------------------------------------------
 * 5. A row held only by a spent pool, nothing running: what the desk hears.
 * ------------------------------------------------------------------------- */

describe('two hours of a codex-only row against a spent Codex pool', () => {
  const lunaOnly = {
    default: {},
    byClass: { luna: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' } },
  } as const

  const simulate = () => {
    let state: RunState = {
      ...run({ queue: [row('luna-row', 'luna')] }),
      taskAgents: lunaOnly,
      poolReadings: { codex: win(96), 'codex-luna': win(96), claude: win(20) },
    }
    const wakes: string[] = []
    const noRoom: string[] = []
    for (let m = 0; m <= 120; m += 1) {
      const now = instant(NOW + m * 60_000)
      state = { ...state, readings: [readingAt(20, now)] }
      const out = decide(state, now)
      const sent: Event[] = []
      for (const c of out.commands)
        if (c.kind === 'wake') {
          wakes.push(`${m}:${c.prompt}`)
          sent.push({
            at: now,
            kind: 'prompt.sent',
            prompt: c.prompt,
            to: 'atlas',
            origin: { kind: 'machine' },
            causedBy: null,
          } as never)
        }
      for (const e of out.events) if (e.kind === 'run.no_room') noRoom.push(`${m}:${e.why}`)
      state = replay([...(out.events as unknown as readonly Event[]), ...sent], state)
    }
    return { wakes, noRoom, phase: state.phase }
  }

  it('does not wake the desk more than twice', () => {
    expect(simulate().wakes.length).toBeLessThanOrEqual(2)
  })

  /**
   * `run.no_room` is written when a row's reason changes, not on each tick
   * that repeats it: two hours of one spent pool is one line, where it was 121.
   */
  it('logs the refusal once, while its reason stands', () => {
    expect(simulate().noRoom).toEqual(['0:pool-budget-reached'])
  })
})
