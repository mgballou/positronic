/**
 * Adversarial — a pot spent past its whole is an ordinary reading.
 *
 * Every budget is a pot, a period and a position in it (his ruling of 21
 * September), so *"spent 105% of Copilot's 13,000 credits"* is a reading like
 * any other. `percent()` refused it, so an overspent Codex account either threw
 * in its reader and left the last figure standing (the adversarial review of 24
 * September, row 15) or was clamped to 100 and lost how far past it was.
 *
 * A spent share is not a `Percent`. It is recorded as read, refuses admission
 * as `pool-overdrawn` with the points past the whole, and prints as `105%`.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../../src/decide.js'
import { EMPTY_RUN_STATE } from '../../src/event.js'
import type { RunSeed, RunState, Task } from '../../src/index.js'
import {
  codexWindowPercent,
  overPoolBudget,
  poolHeadroom,
  poolHeadroomLine,
} from '../../src/pool-budget.js'
import type { PoolBudgetReading } from '../../src/pool-budget.js'
import { poolWindowOf } from '../../src/pool-reader.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  overdrawnBy,
  paneId,
  percent,
  spentShare,
  taskId,
  zone,
} from '../../src/primitives.js'
import { reduce } from '../../src/reduce.js'

const NOW = instant(1_787_461_650_000)

const seed: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 5,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: {
    default: { pool: 'claude' },
    byClass: { codex: { kind: 'codex', pool: 'codex' } },
  },
  pools: {
    claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 85 } },
    codex: { concurrency: 3, budget: { shape: 'window', ceilingPct: 90 } },
  },
}

const CODEX_ROW: Task = {
  id: taskId('codex-task'),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/x.md',
  class: 'codex',
}

const stateReading = (codex: number): RunState => ({
  ...EMPTY_RUN_STATE(seed),
  phase: 'dispatching',
  readings: [
    {
      kind: 'reading',
      percent: percent(20),
      resetFace: clockFace('5:00am'),
      readAt: NOW,
      source: paneId('pane'),
      paneState: 'working',
    },
  ],
  queue: [CODEX_ROW],
  poolReadings: { codex: { shape: 'window', percent: spentShare(codex) } },
})

const refusalAt = (codex: number) => {
  const out = decide(stateReading(codex), NOW)
  const refusal = out.events.find((e) => e.kind === 'run.no_room')
  return {
    started: out.commands.some((c) => c.kind === 'start-task'),
    why: refusal?.kind === 'run.no_room' ? refusal.why : null,
    pool: refusal?.kind === 'run.no_room' ? refusal.pool : null,
    overdrawnBy: refusal?.kind === 'run.no_room' ? refusal.overdrawnBy : undefined,
  }
}

describe('a spent share', () => {
  it.each([0, 42, 100, 100.0001, 105, 250])('takes %s', (n) => {
    expect(spentShare(n)).toBe(n)
  })

  it.each([-1, -0.0001, Number.NaN, Number.POSITIVE_INFINITY])('refuses %s', (n) => {
    expect(() => spentShare(n)).toThrow()
  })

  it('leaves percent strict, since a percent is a share of a whole', () => {
    expect(percent(100)).toBe(100)
    expect(() => percent(100.0001)).toThrow()
    expect(() => percent(105)).toThrow()
  })

  it('is overdrawn by the points past 100, and by nothing at or under it', () => {
    expect(overdrawnBy(spentShare(100))).toBe(0)
    expect(overdrawnBy(spentShare(42))).toBe(0)
    expect(overdrawnBy(spentShare(100.0001))).toBeCloseTo(0.0001, 10)
    expect(overdrawnBy(spentShare(105))).toBe(5)
    expect(overdrawnBy(spentShare(250))).toBe(150)
  })
})

describe('the readers keep a figure past 100', () => {
  it('Codex reports an overspent account as read, not as 100', () => {
    expect(codexWindowPercent({ windows: [{ used_percent: 105 }] })).toEqual({ percent: 105 })
    expect(
      codexWindowPercent({ windows: [{ used_percent: 11 }, { used_percent: 250 }] }),
    ).toEqual({ percent: 250 })
  })

  it('a reader command reports an overspent window as read, not as 100', () => {
    expect(poolWindowOf({ weekPct: 105 })?.week).toBe(105)
    expect(poolWindowOf({ fiveHourPct: 100.0001 })?.fiveHour).toBe(100.0001)
  })
})

describe('an overdrawn reading is recorded', () => {
  it('folds 105 into the pool reading, stamped with when it was read', () => {
    const reading: PoolBudgetReading = { shape: 'window', percent: spentShare(105) }
    const after = reduce(stateReading(40), {
      id: eventId('e-1'),
      at: NOW,
      kind: 'pool.budget_read',
      pool: 'codex',
      reading,
    })
    expect(after.poolReadings?.['codex']).toEqual({
      shape: 'window',
      percent: 105,
      readAt: NOW,
    })
  })
})

describe('admission against an overdrawn pool', () => {
  it('starts a row under the ceiling', () => {
    expect(refusalAt(50).started).toBe(true)
  })

  it('refuses at exactly 100 as a pool at its ceiling, not overdrawn', () => {
    expect(refusalAt(100)).toEqual({
      started: false,
      why: 'pool-budget-reached',
      pool: 'codex',
      overdrawnBy: undefined,
    })
  })

  it.each([
    [100.0001, 0.0001],
    [105, 5],
    [250, 150],
  ])('refuses at %s as overdrawn by %s points', (read, by) => {
    const out = refusalAt(read)
    expect(out.started).toBe(false)
    expect(out.why).toBe('pool-overdrawn')
    expect(out.pool).toBe('codex')
    expect(out.overdrawnBy).toBeCloseTo(by, 10)
  })

  it('an overdrawn parent refuses a row bound for its child', () => {
    const state: RunState = {
      ...stateReading(0),
      pools: {
        ...seed.pools,
        'codex-luna': {
          concurrency: 3,
          parent: 'codex',
          budget: { shape: 'window', ceilingPct: 90 },
        },
      },
      taskAgents: {
        default: { pool: 'claude' },
        byClass: { codex: { kind: 'codex', pool: 'codex-luna' } },
      },
      poolReadings: {
        codex: { shape: 'window', percent: spentShare(105) },
        'codex-luna': { shape: 'window', percent: spentShare(10) },
      },
    }
    const refusal = decide(state, NOW).events.find((e) => e.kind === 'run.no_room')
    expect(refusal?.kind === 'run.no_room' ? [refusal.why, refusal.pool] : null).toEqual([
      'pool-overdrawn',
      'codex',
    ])
  })
})

describe('an overdrawn pool reads as no room and prints its figure', () => {
  const budget = { shape: 'window', ceilingPct: 90 } as const
  const read = (n: number): PoolBudgetReading => ({ shape: 'window', percent: spentShare(n) })

  it('is over its budget', () => {
    expect(overPoolBudget(budget, read(105))).toBe(true)
    expect(overPoolBudget(budget, read(250))).toBe(true)
  })

  it('headroom says overdrawn, and by how much', () => {
    expect(poolHeadroom(budget, read(105))).toEqual({
      kind: 'overdrawn',
      percent: 105,
      ceilingPct: 90,
      by: 5,
    })
    expect(poolHeadroom(budget, read(100)).kind).toBe('over')
  })

  it('prints 105%, not an error', () => {
    const line = poolHeadroomLine('codex', poolHeadroom(budget, read(105)))
    expect(line).toBe('codex: 105% — overdrawn by 5 points, past the 90% ceiling')
  })

  it('prints a hair past the whole without rounding it back to nothing', () => {
    const line = poolHeadroomLine('codex', poolHeadroom(budget, read(100.0001)))
    expect(line).toBe('codex: 100.0001% — overdrawn by 0.0001 points, past the 90% ceiling')
  })
})
