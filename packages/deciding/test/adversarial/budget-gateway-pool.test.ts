/**
 * Adversarial — a gateway row runs Claude Code and spends none of Claude's money.
 *
 * A gateway row is `kind: 'claude'`, `pool: 'gateway'`: the Claude Code
 * binary, pointed at another provider. A review found `statusBarChanged`
 * asking the runner rather than the pool and counting that row as a pane that paints the Claude
 * `5h` segment. Its sentinel named three more places with the same reading —
 * `claudeCommitment`, the week cap in `spentAt`, and
 * `mayLandOffTheClaudeWindow` — each asking `spendsTheClaudeWindow` of the
 * runner's `kind`.
 *
 * The config: `claude` and `codex` metered at 95, `gateway` a seat with one
 * seat in it.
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
const PANE = paneId('wG:p1')

const metered = { shape: 'window', ceilingPct: 95 } as const

const POOLS = {
  claude: { concurrency: 3, budget: metered },
  codex: { concurrency: 3, budget: metered },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
  gateway: { concurrency: 1, budget: { shape: 'seat' } },
} as const

/** `relay` names no `kind`, so it runs on `claude`, as a gateway row does. */
const TASK_AGENTS = {
  default: {},
  byClass: {
    relay: { model: 'relay-5.3', pool: 'gateway' },
    probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
  },
} as const

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: DEADLINE,
  concurrency: 4,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  week: WEEK,
  taskKind: 'claude',
  taskAgents: TASK_AGENTS,
  pools: POOLS,
}

const readingAt = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('11:00am'),
  weekPercent: null,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

const week = (percentSpent: number) => ({
  percent: percent(percentSpent),
  from: PANE,
  readAt: NOW,
  resetAt: null,
})

const row = (id: string, cls: string, budget = 4): Task => ({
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
  readings: [readingAt(20)],
  poolReadings: { claude: win(20), codex: win(20), 'codex-luna': win(20) },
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
 * 1. A running gateway row reserves its budget against the Claude window.
 * ------------------------------------------------------------------------- */

describe('a gateway row running, a Claude row waiting', () => {
  /**
   * Claude at 20%: (95 - 20) × $0.39 = $29.25 of room. A $26 gateway row reserved
   * in full leaves $3.25, short of the $4 Claude row; left out, the Claude row
   * fits with $25 to spare.
   */
  const withRunning = (running: Task, pool: string | undefined): RunState =>
    run({
      queue: [running, row('probe-row', 'probe')],
      started: [running.id],
      running: [
        {
          task: running,
          pane: paneId('w14T:p1'),
          since: instant(NOW - mins(5)),
          chainIndex: 0,
          ...(pool === undefined ? {} : { pool }),
        },
      ],
    })

  it('starts the Claude row, because the gateway row holds none of the Claude window', () => {
    expect(decided(withRunning(row('relay-row', 'relay', 26), 'gateway')).starts).toEqual(['probe-row'])
  })

  it('reads the pool off the chain when the running entry names none', () => {
    expect(decided(withRunning(row('relay-row', 'relay', 26), undefined)).starts).toEqual([
      'probe-row',
    ])
  })

  it('still reserves a running Claude row against it', () => {
    const out = decided(withRunning(row('big-probe', 'probe', 26), 'claude'))
    expect(out.starts).toEqual([])
    expect(out.refusals).toContain('no-room')
  })
})

/* ---------------------------------------------------------------------------
 * 2. A gateway link is held to the Claude week.
 * ------------------------------------------------------------------------- */

describe('the Claude week over its cap, the Claude five-hour window with room', () => {
  /** 30% is past day two's 28.57% night cap. */
  const overTheWeek = (queue: readonly Task[]): RunState => run({ queue, week: week(30) })

  it('starts a gateway row, which spends none of the Claude week', () => {
    const out = decided(overTheWeek([row('relay-row', 'relay')]))
    expect(out.refusals).not.toContain('week-cap-reached')
    expect(out.starts).toEqual(['relay-row'])
  })

  it('still holds a Claude row to it', () => {
    const out = decided(overTheWeek([row('probe-row', 'probe')]))
    expect(out.starts).toEqual([])
    expect(out.refusals).toEqual(['week-cap-reached'])
  })
})

/* ---------------------------------------------------------------------------
 * 3. A full Claude window ends the run, and holds, with a gateway row to start.
 * ------------------------------------------------------------------------- */

describe('the Claude window full and a gateway row still queued', () => {
  const full = (phase: RunState['phase'], queue: readonly Task[]): RunState =>
    run({
      phase,
      queue,
      readings: [readingAt(96)],
      poolReadings: { claude: win(96), codex: win(20), 'codex-luna': win(20) },
    })

  it('goes back to the queue from settling rather than reporting', () => {
    expect(decided(full('settling', [row('relay-row', 'relay')])).phase).toBe('feed-queue')
  })

  it('starts the gateway row while the Claude window holds', () => {
    const out = decided(full('dispatching', [row('relay-row', 'relay')]))
    expect(out.phase).toBe('holding')
    expect(out.starts).toEqual(['relay-row'])
  })

  it('reports when only Claude rows remain', () => {
    expect(decided(full('settling', [row('probe-row', 'probe')])).phase).toBe('reporting')
  })
})
