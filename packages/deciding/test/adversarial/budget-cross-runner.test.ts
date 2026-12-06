/**
 * Adversarial — the Claude five-hour window's dollar arithmetic, applied to
 * rows and running tasks that never spend it.
 *
 * `select` sizes every row against `freeRoom(headroomOf(state), committed)`,
 * and both halves are Claude's: the headroom is the Claude pane's five-hour
 * reading times the Claude rate, and `committed` is every running task's
 * unspent budget. A Codex task is costed `unmeasured` ("Codex exposes
 * percentage windows, not dollar spend"), which `remainingCommitment` reserves
 * in full — against the Claude window.
 *
 * The config is the live one's shape: every pool metered at 95.
 */

import { describe, expect, it } from 'vitest'

import { runnerSpend } from '../../src/calibrate.js'
import { decide } from '../../src/decide.js'
import type { RunSeed, RunState } from '../../src/event.js'
import { EMPTY_RUN_STATE, measuredTotal } from '../../src/event.js'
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
import type { WindowReading } from '../../src/window.js'

const NOW: Instant = instant(Date.UTC(2026, 8, 2, 6, 0))
const DEADLINE: Instant = instant(Date.UTC(2026, 8, 2, 12, 0))

const metered = { shape: 'window', ceilingPct: 95 } as const
const POOLS = {
  claude: { concurrency: 3, budget: metered },
  codex: { concurrency: 3, budget: metered },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
} as const

const TASK_AGENTS = {
  default: {},
  byClass: {
    luna: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' },
    probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
  },
} as const

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: DEADLINE,
  concurrency: 6,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: TASK_AGENTS,
  pools: POOLS,
}

/** The Claude pane's five-hour figure, resetting at 09:00 UTC — three hours out. */
const claudeAt = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('9:00am'),
  weekPercent: null,
  readAt: NOW,
  source: paneId('wG:p1'),
  paneState: 'working',
})

const row = (id: string, cls: string, budget: number): Task => ({
  id: taskId(id),
  budget: dollars(budget),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
  class: cls,
})

const win = (p: number): PoolBudgetReading => ({ shape: 'window', percent: spentShare(p) })

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  startedAt: instant(NOW - mins(30)),
  ...over,
})

const decided = (state: RunState) => {
  const out = decide(state, NOW)
  return {
    starts: out.commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : [])),
    refusals: out.events.flatMap((e) => (e.kind === 'run.no_room' ? [e.why] : [])),
    phase: out.phase,
  }
}

/* ---------------------------------------------------------------------------
 * 1. A Codex row is refused, or held, on the Claude window.
 * ------------------------------------------------------------------------- */

describe('a Codex row while the Claude five-hour window is at its ceiling', () => {
  const codexHasRoom = { codex: win(10), 'codex-luna': win(10), claude: win(96) }

  it('starts, because it spends none of the Claude window', () => {
    const state = run({
      queue: [row('luna-row', 'luna', 6)],
      readings: [claudeAt(96)],
      poolReadings: codexHasRoom,
    })
    expect(decided(state).starts).toEqual(['luna-row'])
  })

  it('starts when the Claude window has $2 left and the Codex row asks $6', () => {
    /** (95 - 90) points × $0.39 = $1.95 of Claude room. */
    const state = run({
      queue: [row('luna-row', 'luna', 6)],
      readings: [claudeAt(90)],
      poolReadings: { ...codexHasRoom, claude: win(90) },
    })
    expect(decided(state)).toMatchObject({ starts: ['luna-row'] })
  })
})

/* ---------------------------------------------------------------------------
 * 2. Running Codex tasks reserve their whole budgets against the Claude window.
 * ------------------------------------------------------------------------- */

describe('three Codex tasks running, one Claude row waiting', () => {
  const codex = [row('c1', 'luna', 8), row('c2', 'luna', 8), row('c3', 'luna', 8)]
  const runningOn = (t: Task) => ({
    task: t,
    pane: paneId(`${String(t.id)}:pane`),
    since: instant(NOW - mins(5)),
    pool: 'codex-luna',
    chainIndex: 0,
    waitedSeconds: 0,
  })
  const codexSpend = runnerSpend('codex', NOW)
  if (codexSpend === null) throw new Error('codex has a fixed spend')

  /**
   * Claude at 20%: (95 - 20) × $0.39 = $29.25 of room. The Codex rows' $24 of
   * budget is not Claude money, so a $6 Claude row fits with $23 to spare.
   */
  it('starts the Claude row, which fits the Claude window on its own', () => {
    const state = run({
      queue: [...codex, row('probe-row', 'probe', 6)],
      running: codex.map(runningOn),
      started: codex.map((t) => t.id),
      spend: codex.map((t) => ({ task: t.id, spend: codexSpend })),
      readings: [claudeAt(20)],
      poolReadings: { codex: win(10), 'codex-luna': win(10), claude: win(20) },
    })
    expect(decided(state).starts).toEqual(['probe-row'])
  })

  it('does not refuse it no-room', () => {
    const state = run({
      queue: [...codex, row('probe-row', 'probe', 6)],
      running: codex.map(runningOn),
      started: codex.map((t) => t.id),
      spend: codex.map((t) => ({ task: t.id, spend: codexSpend })),
      readings: [claudeAt(20)],
      poolReadings: { codex: win(10), 'codex-luna': win(10), claude: win(20) },
    })
    expect(decided(state).refusals).not.toContain('no-room')
  })
})

/* ---------------------------------------------------------------------------
 * Controls: the same rows start when the Claude window is not the obstacle.
 * ------------------------------------------------------------------------- */

describe('controls', () => {
  it('the Codex row starts with the Claude window at 20%', () => {
    const state = run({
      queue: [row('luna-row', 'luna', 6)],
      readings: [claudeAt(20)],
      poolReadings: { codex: win(10), 'codex-luna': win(10), claude: win(20) },
    })
    expect(decided(state).starts).toEqual(['luna-row'])
  })

  it('the Claude row starts with no Codex tasks running', () => {
    const state = run({
      queue: [row('probe-row', 'probe', 6)],
      readings: [claudeAt(20)],
      poolReadings: { codex: win(10), 'codex-luna': win(10), claude: win(20) },
    })
    expect(decided(state).starts).toEqual(['probe-row'])
  })

  it('what the Claude-full tick does with the Codex row: holds the whole run', () => {
    const state = run({
      queue: [row('luna-row', 'luna', 6)],
      readings: [claudeAt(96)],
      poolReadings: { codex: win(10), 'codex-luna': win(10), claude: win(96) },
    })
    expect(decided(state).phase).toBe('holding')
  })
})

/* ---------------------------------------------------------------------------
 * 3. One Codex task turns calibration off for the rest of the run.
 *
 * The observer writes `calibration.sampled` only when
 * `measuredTotal` is not null, and `measuredTotal` is null while any started
 * task is unmeasured — which a Codex task is for good. A Codex task spends
 * none of the Claude window, so leaving it out cannot bias the fit.
 * ------------------------------------------------------------------------- */

describe('the Claude spend total once a Codex task has started', () => {
  it('is the Claude tasks sum, not null', () => {
    const codexSpend = runnerSpend('codex', NOW)
    if (codexSpend === null) throw new Error('codex has a fixed spend')
    const state = run({
      started: [taskId('claude-row'), taskId('codex-row')],
      spend: [
        {
          task: taskId('claude-row'),
          spend: { kind: 'measured', dollars: dollars(7), from: 'transcript', at: NOW },
        },
        { task: taskId('codex-row'), spend: codexSpend },
      ],
    })
    expect(measuredTotal(state)).toBe(7)
  })
})
