import { describe, expect, it } from 'vitest'

import { loadConfig } from '../src/config.js'
import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { reduce } from '../src/reduce.js'
import type { RunSeed, RunState, Task } from '../src/index.js'
import {
  POOL_READING_MAX_AGE,
  HAS_WINDOW_READER,
  codexWindowPercent,
  overPoolBudget,
  poolHeadroom,
  poolHeadroomLine,
  readingForPool,
  readerKindForPool,
} from '../src/pool-budget.js'
import type { PoolBudgetReading } from '../src/pool-budget.js'
import { codexPoolReading, codexWeekOf } from '../src/pool-budget.js'
import { DEFAULT_WEEK_PLAN } from '../src/week.js'
import { TASK_AGENT_KINDS } from '../src/config.js'
import type { TaskAgentsConfig } from '../src/config.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
  spentShare,
} from '../src/primitives.js'

const NOW = instant(1_787_461_650_000)
const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('pane'),
    paneState: 'working' as const,
  },
]

const baseTask: Task = {
  id: taskId('alpha'),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/x.md',
}

const seed = (over: Partial<RunSeed> = {}): RunSeed => ({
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
    byClass: {
      codex: { kind: 'codex', pool: 'codex' },
      copilot: { pool: 'copilot' },
    },
  },
  pools: {
    claude: {
      concurrency: 2,
      budget: { shape: 'window', ceilingPct: 85 },
    },
    codex: {
      concurrency: 3,
      budget: { shape: 'window', ceilingPct: 90 },
    },
    copilot: {
      concurrency: 1,
      budget: { shape: 'seat' },
    },
  },
  ...over,
})

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(seed()),
  phase: 'dispatching',
  readings: ROOM,
  ...over,
})

describe('overPoolBudget', () => {
  it('returns true when a window pool is at or past its ceiling', () => {
    expect(
      overPoolBudget(
        { shape: 'window', ceilingPct: 85 },
        { shape: 'window', percent: spentShare(85) },
      ),
    ).toBe(true)
    expect(
      overPoolBudget(
        { shape: 'window', ceilingPct: 85 },
        { shape: 'window', percent: spentShare(90) },
      ),
    ).toBe(true)
  })

  it('returns false when a window pool has room', () => {
    expect(
      overPoolBudget(
        { shape: 'window', ceilingPct: 85 },
        { shape: 'window', percent: spentShare(80) },
      ),
    ).toBe(false)
  })

  it('returns false for a seat budget', () => {
    expect(overPoolBudget({ shape: 'seat' }, { shape: 'seat' })).toBe(false)
  })

  it('returns false for a metered budget', () => {
    expect(overPoolBudget({ shape: 'metered' }, { shape: 'metered' })).toBe(false)
  })

  it('returns false when no reading exists', () => {
    expect(overPoolBudget({ shape: 'window', ceilingPct: 85 }, null)).toBe(false)
  })

  it('returns false when the reading has a null percent', () => {
    expect(
      overPoolBudget({ shape: 'window', ceilingPct: 85 }, { shape: 'window', percent: null }),
    ).toBe(false)
  })
})

describe('poolHeadroom', () => {
  it('reports room when the reading is below the ceiling', () => {
    const h = poolHeadroom(
      { shape: 'window', ceilingPct: 85 },
      { shape: 'window', percent: spentShare(70) },
    )
    expect(h.kind).toBe('room')
  })

  it('reports over when the reading is at the ceiling', () => {
    const h = poolHeadroom(
      { shape: 'window', ceilingPct: 85 },
      { shape: 'window', percent: spentShare(85) },
    )
    expect(h.kind).toBe('over')
  })

  it('reports unknown when no reading exists', () => {
    const h = poolHeadroom({ shape: 'window', ceilingPct: 85 }, null)
    expect(h.kind).toBe('unknown')
  })

  it('reports unknown when the percent is null', () => {
    const h = poolHeadroom(
      { shape: 'window', ceilingPct: 85 },
      { shape: 'window', percent: null },
    )
    expect(h.kind).toBe('unknown')
  })

  it('reports unlimited for a seat', () => {
    expect(poolHeadroom({ shape: 'seat' }, null).kind).toBe('unlimited')
  })

  it('reports unknown for a metered pool', () => {
    const h = poolHeadroom({ shape: 'metered' }, null)
    expect(h.kind).toBe('unknown')
    expect(h.kind === 'unknown' ? h.why : '').toBe('metered, with no reader for its dollars')
  })

  it('does not say a metered pool that names a reader has none', () => {
    const h = poolHeadroom({ shape: 'metered', reader: { command: ['read-credit'] } }, null)
    expect(h).toEqual({ kind: 'unknown', why: 'metered; positronic week prints the dollars left' })
  })

  it('reports unknown when no budget is configured', () => {
    expect(poolHeadroom(undefined, null).kind).toBe('unknown')
  })
})

describe('poolHeadroomLine', () => {
  it('shows room', () => {
    const line = poolHeadroomLine('claude', {
      kind: 'room',
      percent: 70,
      ceilingPct: 85,
    })
    expect(line).toContain('15.0 points of room')
  })

  it('shows unlimited for seats', () => {
    expect(poolHeadroomLine('copilot', { kind: 'unlimited' })).toContain('seat')
  })

  it('shows unknown', () => {
    expect(poolHeadroomLine('api', { kind: 'unknown', why: 'no reader' })).toContain('unknown')
  })
})

describe('a pool at its ceiling stops rows bound for that pool and no others', () => {
  it('refuses a task when its pool is over budget', () => {
    const poolReadings: Record<string, PoolBudgetReading> = {
      codex: { shape: 'window', percent: spentShare(92) },
    }
    const out = decide(
      state({
        queue: [{ ...baseTask, id: taskId('codex-task'), class: 'codex' }],
        poolReadings,
      }),
      NOW,
    )
    const refusal = out.events.find((e) => e.kind === 'run.no_room')
    expect(refusal?.kind === 'run.no_room' ? refusal.why : null).toBe('pool-budget-reached')
    expect(refusal?.kind === 'run.no_room' ? refusal.pool : null).toBe('codex')
  })

  it('allows a task in a different pool while one pool is over budget', () => {
    const poolReadings: Record<string, PoolBudgetReading> = {
      codex: { shape: 'window', percent: spentShare(92) },
    }
    const out = decide(
      state({
        queue: [
          { ...baseTask, id: taskId('claude-task') },
          { ...baseTask, id: taskId('codex-task'), class: 'codex' },
        ],
        poolReadings,
      }),
      NOW,
    )
    const started = out.commands.filter((c) => c.kind === 'start-task')
    expect(started).toHaveLength(1)
    expect(started[0]?.kind === 'start-task' ? started[0].task : null).toBe(
      taskId('claude-task'),
    )
    const refusal = out.events.find(
      (e) => e.kind === 'run.no_room' && e.why === 'pool-budget-reached',
    )
    expect(refusal).toBeDefined()
  })

  it('allows a task when its pool has room', () => {
    const poolReadings: Record<string, PoolBudgetReading> = {
      codex: { shape: 'window', percent: spentShare(50) },
    }
    const out = decide(
      state({
        queue: [{ ...baseTask, id: taskId('codex-task'), class: 'codex' }],
        poolReadings,
      }),
      NOW,
    )
    const started = out.commands.filter((c) => c.kind === 'start-task')
    expect(started).toHaveLength(1)
  })

  it('allows a task in a seat pool regardless', () => {
    const poolReadings: Record<string, PoolBudgetReading> = {
      copilot: { shape: 'seat' },
    }
    const out = decide(
      state({
        queue: [{ ...baseTask, id: taskId('copilot-task'), class: 'copilot' }],
        poolReadings,
      }),
      NOW,
    )
    const started = out.commands.filter((c) => c.kind === 'start-task')
    expect(started).toHaveLength(1)
  })
})

describe('a pool with no reader is reported unknown and never as zero', () => {
  it('overPoolBudget returns false, not true, for an unread window pool', () => {
    expect(overPoolBudget({ shape: 'window', ceilingPct: 85 }, null)).toBe(false)
  })

  it('poolHeadroom says unknown, not zero room', () => {
    const h = poolHeadroom({ shape: 'window', ceilingPct: 85 }, null)
    expect(h.kind).toBe('unknown')
    expect(h.kind === 'unknown' ? h.why : '').toBe('no reading')
  })

  it('a metered pool always reports unknown', () => {
    const h = poolHeadroom({ shape: 'metered' }, null)
    expect(h.kind).toBe('unknown')
  })
})

describe('backward compatibility — a config with no per-pool budget behaves as today', () => {
  it('a config with pools but no budget fields loads and works', () => {
    const loaded = loadConfig({
      version: 1,
      agent: { name: 'the-assistant', repo: '/somewhere' },
      zone: 'America/New_York',
      lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 2 } },
      budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.3 },
      pools: {
        codex: { concurrency: 3 },
        'codex-luna': { concurrency: 3, parent: 'codex' },
      },
    })
    expect(loaded.kind).toBe('loaded')
  })

  it('does not refuse a task in a pool that has no budget', () => {
    const noBudgetSeed: RunSeed = {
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
        default: {},
        byClass: { codex: { kind: 'codex', pool: 'codex' } },
      },
      pools: {
        codex: { concurrency: 3 },
      },
    }
    const out = decide(
      {
        ...EMPTY_RUN_STATE(noBudgetSeed),
        phase: 'dispatching',
        readings: ROOM,
        queue: [{ ...baseTask, class: 'codex' }],
      },
      NOW,
    )
    const started = out.commands.filter((c) => c.kind === 'start-task')
    expect(started).toHaveLength(1)
  })

  it('a config with no pools at all loads as before', () => {
    const loaded = loadConfig({
      version: 1,
      agent: { name: 'the-assistant', repo: '/somewhere' },
      zone: 'America/New_York',
      lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 2 } },
      budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.3 },
    })
    expect(loaded.kind).toBe('loaded')
    if (loaded.kind === 'loaded') {
      expect(loaded.config.pools).toBeUndefined()
    }
  })
})

describe('pool.budget_read event folds into RunState', () => {
  it('records a reading for a pool', () => {
    const s = EMPTY_RUN_STATE(seed())
    const reading: PoolBudgetReading = { shape: 'window', percent: spentShare(42) }
    const after = reduce(s, {
      id: eventId('pool-read-1'),
      at: NOW,
      kind: 'pool.budget_read',
      pool: 'codex',
      reading,
    })
    expect(after.poolReadings?.['codex']).toEqual({ ...reading, readAt: NOW })
  })

  it('updates an existing reading for a pool', () => {
    const s = EMPTY_RUN_STATE(seed())
    const first = reduce(s, {
      id: eventId('pool-read-1'),
      at: NOW,
      kind: 'pool.budget_read',
      pool: 'codex',
      reading: { shape: 'window', percent: spentShare(42) },
    })
    const second = reduce(first, {
      id: eventId('pool-read-2'),
      at: instant(NOW + 1000),
      kind: 'pool.budget_read',
      pool: 'codex',
      reading: { shape: 'window', percent: spentShare(65) },
    })
    const codexReading = second.poolReadings?.['codex']
    expect(codexReading?.shape === 'window' ? codexReading.percent : null).toBe(percent(65))
  })
})

describe('pool budget config validation', () => {
  it('loads a window budget with a ceiling', () => {
    const loaded = loadConfig({
      version: 1,
      agent: { name: 'the-assistant', repo: '/somewhere' },
      zone: 'America/New_York',
      lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 2 } },
      budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.3 },
      pools: {
        claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 85 } },
        codex: { concurrency: 3, budget: { shape: 'window', ceilingPct: 90 } },
        copilot: { concurrency: 1, budget: { shape: 'seat' } },
        api: { concurrency: 1, budget: { shape: 'metered' } },
      },
    })
    expect(loaded.kind).toBe('loaded')
    if (loaded.kind === 'loaded') {
      const pools = loaded.config.pools ?? {}
      expect(pools['claude']?.budget).toEqual({ shape: 'window', ceilingPct: 85 })
      expect(pools['codex']?.budget).toEqual({ shape: 'window', ceilingPct: 90 })
      expect(pools['copilot']?.budget).toEqual({ shape: 'seat' })
      expect(pools['api']?.budget).toEqual({ shape: 'metered' })
    }
  })

  it('refuses a window ceiling above 100', () => {
    const loaded = loadConfig({
      version: 1,
      agent: { name: 'the-assistant', repo: '/somewhere' },
      zone: 'America/New_York',
      lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 2 } },
      budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.3 },
      pools: {
        claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 110 } },
      },
    })
    expect(loaded.kind).toBe('refused')
  })
})

describe('readerKindForPool', () => {
  const table: TaskAgentsConfig = {
    default: { pool: 'claude' },
    byClass: {
      codex: { kind: 'codex', pool: 'codex' },
      copilot: { pool: 'copilot' },
    },
  }

  it('finds the codex kind for a pool used by a codex runner', () => {
    expect(readerKindForPool('codex', table, TASK_AGENT_KINDS, undefined)).toBe('codex')
  })

  it('treats opencode as a seat runner until it has a window reader', () => {
    expect(HAS_WINDOW_READER.opencode).toBe(false)
  })

  it('finds claude for a pool used by the default runner', () => {
    expect(readerKindForPool('claude', table, TASK_AGENT_KINDS, undefined)).toBe('claude')
  })

  it('finds claude for a pool used by a runner with no explicit kind', () => {
    expect(readerKindForPool('copilot', table, TASK_AGENT_KINDS, undefined)).toBe('claude')
  })

  it('falls back to the pool name when it matches a known kind', () => {
    expect(readerKindForPool('claude', undefined, TASK_AGENT_KINDS, undefined)).toBe('claude')
  })

  it('returns undefined for an unknown pool with no table', () => {
    expect(readerKindForPool('mystery', undefined, TASK_AGENT_KINDS, undefined)).toBeUndefined()
  })

  it('finds the kind from a runner chain', () => {
    const chained: TaskAgentsConfig = {
      default: {},
      byClass: {
        code: [{ kind: 'codex', pool: 'codex-luna' }, { pool: 'claude' }],
      },
    }
    expect(readerKindForPool('codex-luna', chained, TASK_AGENT_KINDS, undefined)).toBe('codex')
  })

  it('asks the parent pool for a reader when the child has no runner', () => {
    const pools = {
      codex: { concurrency: 3 },
      'codex-heavy': { concurrency: 2, parent: 'codex' },
    }
    expect(readerKindForPool('codex-heavy', table, TASK_AGENT_KINDS, pools)).toBe('codex')
  })

  it('returns undefined for an unnamed pool with no parent reader', () => {
    const pools = {
      mystery: { concurrency: 1 },
    }
    expect(readerKindForPool('mystery', undefined, TASK_AGENT_KINDS, pools)).toBeUndefined()
  })
})

describe('readingForPool', () => {
  it('uses the parent reading when the child has no reading', () => {
    const reading: PoolBudgetReading = { shape: 'window', percent: spentShare(11) }
    expect(
      readingForPool(
        'codex-heavy',
        { codex: reading },
        {
          codex: { concurrency: 3 },
          'codex-heavy': { concurrency: 2, parent: 'codex' },
        },
      ),
    ).toBe(reading)
  })

  it('returns no reading for an unnamed pool with no parent', () => {
    expect(readingForPool('mystery', {}, { mystery: { concurrency: 1 } })).toBeNull()
  })
})

/**
 * The adversarial review of 24 September, row 15: one read of 96% and a reader
 * that never answered again held a Codex row for six hours.
 */
describe('a pool reading ages', () => {
  const POOLS = { codex: { concurrency: 3 }, 'codex-luna': { concurrency: 3, parent: 'codex' } }
  const read: PoolBudgetReading = { shape: 'window', percent: spentShare(96), readAt: NOW }

  it('stands while it is younger than the limit', () => {
    const now = instant(NOW + POOL_READING_MAX_AGE)
    expect(readingForPool('codex', { codex: read }, POOLS, now)).toBe(read)
  })

  it('counts as no reading once it is older', () => {
    const now = instant(NOW + POOL_READING_MAX_AGE + 1)
    expect(readingForPool('codex', { codex: read }, POOLS, now)).toBeNull()
  })

  it('lets a fresh parent govern a child whose own reading went stale', () => {
    const parent: PoolBudgetReading = {
      shape: 'window',
      percent: spentShare(40),
      readAt: instant(NOW + POOL_READING_MAX_AGE),
    }
    const now = instant(NOW + POOL_READING_MAX_AGE + 1)
    expect(
      readingForPool('codex-luna', { codex: parent, 'codex-luna': read }, POOLS, now),
    ).toBe(parent)
  })

  it('never ages a reading that carries no time', () => {
    const fresh: PoolBudgetReading = { shape: 'window', percent: spentShare(96) }
    const now = instant(NOW + 10 * POOL_READING_MAX_AGE)
    expect(readingForPool('codex', { codex: fresh }, POOLS, now)).toBe(fresh)
  })

  it('is stamped with the time of the line that carried it', () => {
    const after = reduce(EMPTY_RUN_STATE(seed()), {
      id: eventId('pool-read-1'),
      at: NOW,
      kind: 'pool.budget_read',
      pool: 'codex',
      reading: { shape: 'window', percent: spentShare(96) },
    })
    const reading = after.poolReadings?.['codex']
    expect(reading?.shape === 'window' ? reading.readAt : null).toBe(NOW)
  })
})

describe('a failed reader degrades to unknown, never to zero', () => {
  it('a null reading is not zero — it means nobody has read', () => {
    const reading: PoolBudgetReading = { shape: 'window', percent: null }
    expect(overPoolBudget({ shape: 'window', ceilingPct: 85 }, reading)).toBe(false)
    const h = poolHeadroom({ shape: 'window', ceilingPct: 85 }, reading)
    expect(h.kind).toBe('unknown')
    expect(h.kind === 'unknown' ? h.why : '').toBe('no reading')
  })

  it('a completely absent reading is also unknown', () => {
    expect(overPoolBudget({ shape: 'window', ceilingPct: 85 }, null)).toBe(false)
    const h = poolHeadroom({ shape: 'window', ceilingPct: 85 }, null)
    expect(h.kind).toBe('unknown')
  })

  it('the headroom line says unknown, not zero', () => {
    const h = poolHeadroom({ shape: 'window', ceilingPct: 85 }, null)
    const line = poolHeadroomLine('codex', h)
    expect(line).toContain('unknown')
    expect(line).not.toContain('0%')
  })
})

/**
 * **The print `codex_usage.py --json` made on 23 September at 23:41, verbatim
 * in the shape this reads.** The 5h window was at 11% and the 7d window at
 * **95%**, against a `ceilingPct` of 95 — and the daemon reported 11, so four
 * Codex pools read as having room they did not have and `queue-empty` went to
 * the desk asking for work bound for them.
 */
describe('a Codex account spends against two clocks', () => {
  const TONIGHT = {
    reading: {},
    windows: [
      { window_minutes: 300, used_percent: 11, reset: false },
      { window_minutes: 10_080, used_percent: 95, reset: false },
    ],
  }

  it('takes the highest window, not the five-hour one', () => {
    expect(codexWindowPercent(TONIGHT)).toEqual({ percent: 95 })
  })

  it('reads an overspent account as the 104 it printed, which spentShare() accepts, and not as a failed read', () => {
    const read = codexWindowPercent({
      reading: {},
      windows: [{ window_minutes: 10_080, used_percent: 104, reset: false }],
    })
    expect(read).toEqual({ percent: 104 })
    expect(() => spentShare(read?.percent ?? 0)).not.toThrow()
  })

  it('is over its ceiling on that figure, where the 5h reading was not', () => {
    const ceiling = { shape: 'window' as const, ceilingPct: 95 }
    const read = codexWindowPercent(TONIGHT)
    expect(
      overPoolBudget(ceiling, { shape: 'window', percent: spentShare(read?.percent ?? 0) }),
    ).toBe(true)
    expect(overPoolBudget(ceiling, { shape: 'window', percent: spentShare(11) })).toBe(false)
  })

  it('ignores a window that has reset and keeps the one that has not', () => {
    expect(
      codexWindowPercent({
        reading: {},
        windows: [
          { window_minutes: 300, used_percent: 11, reset: true },
          { window_minutes: 10_080, used_percent: 95, reset: false },
        ],
      }),
    ).toEqual({ percent: 95 })
  })

  it('reads every window reset as nothing spent, which is not nothing read', () => {
    expect(
      codexWindowPercent({
        reading: {},
        windows: [{ window_minutes: 300, used_percent: 40, reset: true }],
      }),
    ).toEqual({ percent: null })
  })

  it('answers nothing at all when the print names no usable window', () => {
    // A nothing read as a zero is room nobody measured — the rule the rest of
    // this file holds for a missing reading, one layer out.
    expect(codexWindowPercent({ reading: {}, windows: [] })).toBeNull()
    expect(codexWindowPercent({ reading: {}, windows: [{ window_minutes: 300 }] })).toBeNull()
    expect(codexWindowPercent({ windows: [{ window_minutes: 300, reset: true }] })).toBeNull()
    expect(codexWindowPercent({ windows: [{ used_percent: -1, reset: true }, { used_percent: Infinity }] })).toBeNull()
    expect(codexWindowPercent({ reading: null })).toBeNull()
  })
})

describe('codexPoolReading — the week against its day share', () => {
  const NOW = instant(Date.UTC(2026, 8, 25, 5, 44))
  const DAY = 24 * 60 * 60 * 1000
  const terms = {
    anchor: NOW,
    plan: DEFAULT_WEEK_PLAN,
    ceiling: percent(95),
    override: false,
  }
  /** Day 2: the week resets six days out, less the hour already into day 2. */
  const resets = instant(NOW + 6 * DAY - 60 * 60 * 1000)

  it('reads a week at 40% on day 2 as at its ceiling, held', () => {
    const read = codexPoolReading(
      { percent: 40, week: 40, weekResetsAt: resets },
      NOW,
      terms,
      95,
    )
    expect(read.percent).toBe(100)
    expect(read.paceGap).toBeCloseTo(-11.4286, 3)
  })

  it('reads a week at 20% on day 2 under it, with the shortfall as a positive gap', () => {
    const read = codexPoolReading(
      { percent: 20, week: 20, weekResetsAt: resets },
      NOW,
      terms,
      95,
    )
    expect(read.percent).toBeLessThan(95)
    expect(read.paceGap).toBeCloseTo(8.5714, 3)
  })

  it('lets an override lift the share and keep both windows', () => {
    const on = { ...terms, override: true }
    expect(
      codexPoolReading({ percent: 40, week: 40, weekResetsAt: resets }, NOW, on, 95).percent,
    ).toBe(40)
    expect(
      codexPoolReading({ percent: 96, week: 96, weekResetsAt: resets }, NOW, on, 95).percent,
    ).toBe(96)
  })

  it('reads as the windows say with no reset time, or one already past', () => {
    expect(
      codexPoolReading({ percent: 40, week: 40, weekResetsAt: null }, NOW, terms, 95),
    ).toEqual({ percent: 40, paceGap: null, held: 'week' })
    expect(
      codexPoolReading(
        { percent: 40, week: 40, weekResetsAt: instant(NOW - 1) },
        NOW,
        terms,
        95,
      ),
    ).toEqual({ percent: 40, paceGap: null })
  })
})

describe('codexPoolReading — a pool paced none', () => {
  const NOW = instant(Date.UTC(2026, 8, 25, 5, 44))
  const DAY = 24 * 60 * 60 * 1000
  const free = {
    anchor: NOW,
    plan: DEFAULT_WEEK_PLAN,
    ceiling: percent(95),
    override: false,
    pace: 'none' as const,
  }
  /** Day 2, as above: 40% of the week is past day 2's share of 28.6. */
  const resets = instant(NOW + 6 * DAY - 60 * 60 * 1000)

  it('is never held by the day share, and carries no pace gap', () => {
    expect(
      codexPoolReading({ percent: 40, week: 40, weekResetsAt: resets }, NOW, free, 95),
    ).toEqual({ percent: 40, paceGap: null, held: 'week' })
  })

  it('is held at its weekly ceiling and at its five-hour window, both read into the base', () => {
    expect(
      codexPoolReading({ percent: 96, week: 96, weekResetsAt: resets }, NOW, free, 95).percent,
    ).toBe(96)
    expect(
      codexPoolReading({ percent: 97, baseWindow: 'five-hour' }, NOW, free, 95),
    ).toEqual({ percent: 97, paceGap: null, held: 'five-hour' })
  })
})

describe('codexWeekOf', () => {
  it('reads the seven-day window and turns its reset from seconds to milliseconds', () => {
    expect(
      codexWeekOf({
        windows: [
          { window_minutes: 300, used_percent: 47, resets_at: 1790845526 },
          { window_minutes: 10080, used_percent: 20, resets_at: 1791067236 },
        ],
      }),
    ).toEqual({ week: 20, weekResetsAt: 1791067236000 })
  })

  it('is null for a print with no live seven-day window, and carries no reset it was not given', () => {
    expect(codexWeekOf({ windows: [{ window_minutes: 300, used_percent: 47 }] })).toBeNull()
    expect(
      codexWeekOf({ windows: [{ window_minutes: 10080, used_percent: 20, reset: true }] }),
    ).toBeNull()
    expect(codexWeekOf({ windows: [{ window_minutes: 10080, used_percent: 20 }] })).toEqual({
      week: 20,
      weekResetsAt: null,
    })
  })
})
