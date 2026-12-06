/**
 * Adversarial — the three places `a-pool-reads-its-own-window` did not
 * reach.
 *
 * Same config as `budget-pool-admission.test.ts`, which is the live one's
 * shape: every pool carries a `window` budget at 95, the `codex-*` pools are
 * children of `codex`, and `code` rows run Claude first with Codex behind it.
 *
 * - A spent Claude week stopped refilling the whole lane, Codex room or not.
 * - A Claude-first row the Claude window could not pay for was refused
 *   `no-room` rather than falling to its Codex link.
 * - Settling reported a full Claude window as the end of the run while rows
 *   bound for Codex were still waiting to start.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../../src/decide.js'
import type { RunSeed, RunState } from '../../src/event.js'
import { EMPTY_RUN_STATE } from '../../src/event.js'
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

const POOLS = {
  claude: { concurrency: 3, budget: metered },
  codex: { concurrency: 3, budget: metered },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
} as const

const TASK_AGENTS = {
  default: {},
  byClass: {
    code: [
      { model: 'claude-opus-5-5[1m]', pool: 'claude', waitMinutes: 8 },
      { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' },
    ],
    probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
    luna: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' },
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

const readingAt = (spent: number, readAt: Instant = NOW): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt,
  source: PANE,
  paneState: 'working',
})

const week = (percentSpent: number) => ({
  percent: percent(percentSpent),
  from: PANE,
  readAt: NOW,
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
  readings: [readingAt(20)],
  startedAt: STARTED,
  ...over,
})

const wakes = (state: RunState): readonly string[] =>
  decide(state, NOW).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

/* ---------------------------------------------------------------------------
 * 1. A spent Claude week stops refilling, whatever room Codex has.
 * ------------------------------------------------------------------------- */

describe('a refilling lane with an empty queue, the Claude week spent, Codex with room', () => {
  /**
   * 30% is past day two's 28.57% night cap. The daemon feeds the `claude` pool
   * `claudePoolPercent`, which restates that week at 99.7 on the pool's scale.
   */
  const claudeWeekSpent = run({
    phase: 'feed-queue',
    week: week(30),
    poolReadings: { claude: win(99.7), codex: win(20), 'codex-luna': win(20) },
  })

  it('asks for work rather than reporting', () => {
    const out = decide(claudeWeekSpent, NOW)
    expect(out.phase).toBe('feed-queue')
    expect(wakes(claudeWeekSpent)).toContain('queue-empty')
  })

  it('goes back for a row that arrived before the recap', () => {
    const state: RunState = {
      ...claudeWeekSpent,
      phase: 'reporting',
      queue: [row('l', 'luna')],
    }
    expect(decide(state, NOW).phase).toBe('feed-queue')
  })

  it('still reports once every pool is spent', () => {
    const state: RunState = {
      ...claudeWeekSpent,
      poolReadings: { claude: win(99.7), codex: win(96), 'codex-luna': win(96) },
    }
    expect(decide(state, NOW).phase).toBe('reporting')
  })

  it('still reports with no pools table, where the week is the only meter', () => {
    const state: RunState = { ...claudeWeekSpent, pools: undefined, poolReadings: {} }
    expect(decide(state, NOW).phase).toBe('reporting')
  })
})

/* ---------------------------------------------------------------------------
 * 2. A Claude-first row with no Claude dollar room does not fall to Codex.
 * ------------------------------------------------------------------------- */

describe('a Claude-first row the Claude window cannot pay for', () => {
  /**
   * 94% against a 95% ceiling at $0.39 a point is $0.39 of room, against a $4
   * row. Under the ceiling, so the run is not holding, and the `claude` pool
   * is under its budget, so the walk's own tests all pass the Claude link.
   */
  const tight = (queue: readonly Task[]): RunState =>
    run({
      queue,
      readings: [readingAt(94)],
      poolReadings: { claude: win(94), codex: win(20), 'codex-luna': win(20) },
    })

  it('falls to its Codex link and starts there', () => {
    const out = decide(tight([row('code-row', 'code')]), NOW)
    const starts = out.commands.flatMap((c) => (c.kind === 'start-task' ? [c] : []))
    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({
      task: taskId('code-row'),
      chainIndex: 1,
      pool: 'codex-luna',
    })
    expect(out.events.map((e) => e.kind)).toContain('runner.fell')
  })

  it('does not hold the Claude window against the row once it runs on Codex', () => {
    const out = decide(tight([row('code-row', 'code'), row('code-two', 'code')]), NOW)
    const started = out.commands.flatMap((c) =>
      c.kind === 'start-task' ? [String(c.task)] : [],
    )
    expect(started).toEqual(['code-row', 'code-two'])
  })

  it('leaves a Claude-only row refused no-room', () => {
    const out = decide(tight([row('probe-row', 'probe')]), NOW)
    expect(out.commands.some((c) => c.kind === 'start-task')).toBe(false)
    const why = out.events.flatMap((e) => (e.kind === 'run.no_room' ? [e.why] : []))
    expect(why).toEqual(['no-room'])
  })
})

/* ---------------------------------------------------------------------------
 * 3. Settling reports a full Claude window with Codex rows still to start.
 * ------------------------------------------------------------------------- */

describe('settling with the Claude window full and a Codex row still queued', () => {
  const full = (queue: readonly Task[]): RunState =>
    run({
      phase: 'settling',
      refill: false,
      queue,
      readings: [readingAt(96)],
      poolReadings: { claude: win(96), codex: win(20), 'codex-luna': win(20) },
    })

  it('goes back to the queue rather than reporting', () => {
    expect(decide(full([row('luna-row', 'luna')]), NOW).phase).toBe('feed-queue')
  })

  it('reports when only Claude rows remain', () => {
    expect(decide(full([row('probe-row', 'probe')]), NOW).phase).toBe('reporting')
  })
})
