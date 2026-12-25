import { describe, expect, it } from 'vitest'

import { poolBudgetsGovern } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { governsFacts } from '../src/governs.js'
import type { PoolBudgetReading } from '../src/pool-budget.js'
import { POOL_READING_MAX_AGE } from '../src/pool-budget.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  spentShare,
  taskId,
  zone,
} from '../src/primitives.js'
import type { PromptSlots, PromptTemplate } from '../src/prompt.js'
import { promptFor, purposeSlot, render } from '../src/prompt.js'
import type { Task } from '../src/queue.js'
import type { WeekPlan } from '../src/week.js'
import type { WindowReading } from '../src/window.js'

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
const STARTED: Instant = instant(Date.UTC(2026, 8, 2, 9, 30))
const DEADLINE: Instant = instant(Date.UTC(2026, 8, 2, 20, 0))
const PANE = paneId('wG:p1')

const metered = { shape: 'window', ceilingPct: 95 } as const

const POOLS = {
  claude: { concurrency: 3, budget: metered },
  codex: { concurrency: 3, budget: metered },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
  gateway: { concurrency: 1, budget: { shape: 'seat' } },
} as const

const MIXED_POOLS = {
  claude: { concurrency: 3 },
  codex: { concurrency: 3, budget: metered },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: metered },
} as const

const TASK_AGENTS = {
  default: {},
  byClass: {
    luna: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' },
    probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
    fallback: [
      { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna', waitMinutes: 15 },
      { model: 'claude-sonnet-5', pool: 'claude' },
    ],
    relay: { kind: 'claude', model: 'relay-4.6', pool: 'gateway', envFile: '/etc/gateway.env' },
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

const week = (percentSpent: number, readAt: Instant = NOW) => ({
  percent: percent(percentSpent),
  from: PANE,
  readAt,
  resetAt: null,
})

const row = (id: string, cls: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  class: cls,
  ...over,
})

const win = (p: number, readAt: Instant = NOW): PoolBudgetReading => ({
  shape: 'window',
  percent: spentShare(p),
  readAt,
})

const run = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: [readingAt(20)],
  startedAt: STARTED,
  ...over,
})

const renderLaneWake = (state: RunState, now: Instant = NOW): string => {
  const t: PromptTemplate = promptFor('lane-wake')
  const slots: PromptSlots = {
    now: new Date(now).toISOString(),
    lane: 'codex-night',
    runId: '2026-09-02-codex-night',
    queuePath: 'queue/codex-night',
    pending: String(state.queue.length),
    purpose: purposeSlot('lane-wake', undefined),
    until: '08:00',
    governs: governsFacts(state, now),
    reminders: '',
  }
  return render(t, slots).body
}

describe('the five week* slots are replaced by one {governs} slot on lane prompts', () => {
  const LANE_PROMPTS = [
    'midnight-wake',
    'noon-wake',
    'lane-wake',
    'window-exhausted',
    'feed-queue',
  ] as const

  it.each(LANE_PROMPTS)('%s replaces the five week* slots with governs', (kind) => {
    const t = promptFor(kind)
    expect(t.needs).toContain('governs')
    for (const removed of ['week', 'weekCap', 'weekDay', 'weekResets', 'weekNote']) {
      expect(t.needs).not.toContain(removed)
    }
  })
})

describe('a Codex-only queue', () => {
  const codexOnly = run({
    queue: [
      row('codex-one', 'luna', { pools: ['codex-luna'] }),
      row('codex-two', 'luna', { pools: ['codex-luna'] }),
    ],
    week: week(45),
    poolReadings: {
      claude: win(88),
      codex: win(32),
      'codex-luna': win(32),
    },
  })

  it('has poolBudgetsGovern true for every pending row', () => {
    for (const task of codexOnly.queue) {
      expect(poolBudgetsGovern(task, codexOnly)).toBe(true)
    }
  })

  it('shows only the Codex pool reading against its own ceiling, with no seven-day figure', () => {
    const body = renderLaneWake(codexOnly)
    expect(body).toContain('codex-luna: 32% of 95% ceiling, 63.0 points of room')
    expect(body).toContain('codex-one')
    expect(body).toContain('codex-two')
    expect(body).not.toContain('claude')
    expect(body).not.toContain('45%')
    expect(body).not.toMatch(/seven-day|day \d+ of seven|resets /i)
  })
})

describe('pool budget readings in governsFacts', () => {
  it('notes a parent pool reading when the parent diverges or is over ceiling', () => {
    const parentSpent = run({
      queue: [row('codex-one', 'luna', { pools: ['codex-luna'] })],
      week: week(45),
      poolReadings: {
        codex: win(96),
        'codex-luna': win(40),
      },
    })
    const facts = governsFacts(parentSpent, NOW)
    expect(facts).toContain('codex-luna: 40% of 95% ceiling, 55.0 points of room')
    expect(facts).toContain('codex: 96% past the 95% ceiling')
    expect(facts).not.toMatch(/seven-day|45%/i)
  })

  it('reports stale readings as unknown instead of zero', () => {
    const staleAt = instant(NOW - POOL_READING_MAX_AGE - 1)
    const stale = run({
      queue: [row('codex-one', 'luna', { pools: ['codex-luna'] })],
      poolReadings: {
        'codex-luna': win(20, staleAt),
      },
    })
    const facts = governsFacts(stale, NOW)
    expect(facts).toContain('codex-luna: unknown — no reading')
    expect(facts).not.toMatch(/seven-day/i)
  })

  it('works with a Codex-default taskAgents table without per-row pool pins', () => {
    const codexDefault = run({
      taskKind: 'codex',
      taskAgents: {
        default: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna' },
        byClass: {},
      },
      queue: [row('default-codex', 'anything')],
      week: week(45),
      poolReadings: {
        claude: win(88),
        codex: win(18),
        'codex-luna': win(18),
      },
    })
    expect(poolBudgetsGovern(codexDefault.queue[0]!, codexDefault)).toBe(true)
    const facts = governsFacts(codexDefault, NOW)
    expect(facts).toContain('codex-luna: 18% of 95% ceiling, 77.0 points of room')
    expect(facts).toContain('default-codex')
    expect(facts).not.toContain('claude')
    expect(facts).not.toMatch(/seven-day|45%/i)
  })

  it('formats over-ceiling and overdrawn pool readings', () => {
    const over = run({
      queue: [row('codex-one', 'luna', { pools: ['codex-luna'] })],
      poolReadings: { 'codex-luna': win(96) },
    })
    expect(governsFacts(over, NOW)).toContain('codex-luna: 96% past the 95% ceiling')

    const overdrawn = run({
      queue: [row('codex-one', 'luna', { pools: ['codex-luna'] })],
      poolReadings: { 'codex-luna': win(105) },
    })
    expect(governsFacts(overdrawn, NOW)).toContain(
      'codex-luna: 105% — overdrawn by 5 points, past the 95% ceiling',
    )
  })
})

describe('rendering all five lane prompts with governsFacts', () => {
  const codexOnly = run({
    queue: [
      row('codex-one', 'luna', { pools: ['codex-luna'] }),
      row('codex-two', 'luna', { pools: ['codex-luna'] }),
    ],
    week: week(45),
    poolReadings: {
      claude: win(88),
      codex: win(32),
      'codex-luna': win(32),
    },
  })

  it('renders all five lane prompts cleanly with governsFacts', () => {
    const common: Record<string, string> = {
      now: new Date(NOW).toISOString(),
      lane: 'codex-night',
      runId: '2026-09-02-codex-night',
      purpose: '',
      queuePath: 'queue/codex-night',
      pending: '2',
      runnable: '2',
      until: '08:00',
      windowLeft: '$30.00',
      percent: '96%',
      ceiling: '95%',
      resetAt: '11:00am',
      afterReset: 'More windows remain before the deadline.',
      governs: governsFacts(codexOnly, NOW),
    }
    for (const kind of [
      'midnight-wake',
      'noon-wake',
      'lane-wake',
      'window-exhausted',
      'feed-queue',
    ] as const) {
      const t = promptFor(kind)
      const slots = Object.fromEntries(t.needs.map((n) => [n, common[n] ?? '']))
      const body = render(t, slots).body
      expect(body).toContain('codex-luna: 32% of 95% ceiling, 63.0 points of room')
      expect(body).not.toMatch(/seven-day|45%/i)
      expect(body).not.toMatch(/\{[a-zA-Z]+\}/)
    }
  })
})

describe('a mixed queue', () => {
  const mixed = run({
    pools: MIXED_POOLS,
    queue: [
      row('codex-only-row', 'luna', { pools: ['codex-luna'] }),
      row('claude-unmetered-row', 'probe'),
    ],
    week: week(19),
    poolReadings: {
      codex: win(25),
      'codex-luna': win(25),
    },
  })

  it('marks the Codex row as pool-governed and the unmetered row as week-governed', () => {
    expect(poolBudgetsGovern(mixed.queue[0]!, mixed)).toBe(true)
    expect(poolBudgetsGovern(mixed.queue[1]!, mixed)).toBe(false)
  })

  it('names the week only for the rows it still governs', () => {
    const body = renderLaneWake(mixed)
    expect(body).toContain('codex-luna: 25% of 95% ceiling, 70.0 points of room')
    expect(body).toContain('codex-only-row')

    const weekMatch = /The seven-day week governs:[^\n]+/.exec(body)
    expect(weekMatch).not.toBeNull()
    const weekClause = weekMatch?.[0] ?? ''
    expect(weekClause).toContain('claude-unmetered-row')
    expect(weekClause).not.toContain('codex-only-row')
    expect(weekClause).toContain('19%')
    expect(weekClause).toContain('28.57%')
    expect(weekClause).toContain('day 2 of seven')
  })

  it('keeps a fallback row with an unmetered link under the week while excluding Codex-only rows', () => {
    const withFallback = run({
      pools: MIXED_POOLS,
      queue: [
        row('codex-only-row', 'luna', { pools: ['codex-luna'] }),
        row('fallback-row', 'fallback'),
      ],
      week: week(19),
      poolReadings: {
        'codex-luna': win(25),
      },
    })
    expect(poolBudgetsGovern(withFallback.queue[0]!, withFallback)).toBe(true)
    expect(poolBudgetsGovern(withFallback.queue[1]!, withFallback)).toBe(false)

    const facts = governsFacts(withFallback, NOW)
    const weekLine = /The seven-day week governs:[^\n]+/.exec(facts)?.[0] ?? ''
    expect(weekLine).toContain('fallback-row')
    expect(weekLine).not.toContain('codex-only-row')
  })

  it('drops the seven-day figure once the unmetered row has finished and only Codex rows remain pending', () => {
    const onlyCodexPending = run({
      pools: MIXED_POOLS,
      queue: [
        row('codex-only-row', 'luna', { pools: ['codex-luna'] }),
        row('claude-unmetered-row', 'probe'),
      ],
      sentinels: [
        {
          task: taskId('claude-unmetered-row'),
          seenAt: NOW,
          outcome: 'done',
          next: null,
        },
      ],
      week: week(19),
      poolReadings: {
        'codex-luna': win(25),
      },
    })
    const facts = governsFacts(onlyCodexPending, NOW)
    expect(facts).toContain('codex-luna: 25% of 95% ceiling')
    expect(facts).not.toContain('claude-unmetered-row')
    expect(facts).not.toMatch(/seven-day|19%/i)
  })
})

describe('legacy, seat, and week-boundary states', () => {
  it('renders the seven-day week for an unpooled queue', () => {
    const legacy = run({
      pools: undefined,
      queue: [row('legacy-one', 'probe')],
      week: week(14),
    })
    const facts = governsFacts(legacy, NOW)
    expect(facts).toContain('The seven-day week governs: legacy-one.')
    expect(facts).toContain('14%')
    expect(facts).toContain('28.57%')
    expect(facts).toContain('day 2 of seven')
  })

  it('says unread and none honestly instead of inventing zero', () => {
    const unreadDay = run({
      pools: undefined,
      weekRole: 'day',
      weekAtStart: null,
      week: null,
      queue: [row('day-one', 'probe')],
    })
    const facts = governsFacts(unreadDay, NOW)
    expect(facts).toContain('The week reads unread against a cap of none')
    expect(facts).toContain('nothing has painted a weekly figure yet')
    expect(facts).toContain('nothing has read a weekly figure since this run started')
  })

  it('notes a weekly roll and keeps the reading from the run’s own window', () => {
    /** Tuesday 8 Sep 2026: started 04:30 NY (08:30 UTC), rolled 05:00 NY (09:00 UTC), now 06:00 NY (10:00 UTC). */
    const beforeRoll = instant(Date.UTC(2026, 8, 8, 8, 30))
    const afterRoll = instant(Date.UTC(2026, 8, 8, 10, 0))
    const rolled = run({
      pools: undefined,
      startedAt: beforeRoll,
      queue: [row('rolled-row', 'probe')],
      weekReads: [week(95, beforeRoll), week(0, afterRoll)],
      week: week(0, afterRoll),
    })
    const facts = governsFacts(rolled, afterRoll)
    expect(facts).toContain('The week reads 95% against a cap of 100%')
    expect(facts).toContain('rolled')
  })

  it('reports seat pools without a seven-day figure', () => {
    const seatOnly = run({
      queue: [row('relay-row', 'relay', { pools: ['gateway'] })],
      week: week(50),
    })
    const facts = governsFacts(seatOnly, NOW)
    expect(facts).toContain('gateway: unlimited (seat)')
    expect(facts).toContain('relay-row')
    expect(facts).not.toContain('claude')
    expect(facts).not.toMatch(/seven-day|50%/i)
  })

  it('handles an empty pending queue without inventing a week figure when all pools are metered', () => {
    const emptyMetered = run({
      queue: [],
      week: week(45),
      poolReadings: { 'codex-luna': win(20), codex: win(20), claude: win(10) },
    })
    const facts = governsFacts(emptyMetered, NOW)
    expect(facts).toContain('No pending rows.')
    expect(facts).toContain('codex-luna: 20% of 95% ceiling')
    expect(facts).not.toMatch(/seven-day|45%/i)

    const emptyUnpooled = run({
      pools: undefined,
      queue: [],
      week: week(14),
    })
    const unpooledFacts = governsFacts(emptyUnpooled, NOW)
    expect(unpooledFacts).toContain('No pending rows.')
    expect(unpooledFacts).toContain('14%')
  })

  it('reports unrunnable pinned rows without claiming the seven-day week governs them', () => {
    const unrunnable = run({
      queue: [row('bad-pin', 'luna', { pools: ['nonexistent'] })],
      week: week(30),
    })
    const facts = governsFacts(unrunnable, NOW)
    expect(facts).toContain('No runnable pool for: bad-pin.')
    expect(facts).not.toMatch(/seven-day|30%/i)
  })
})
