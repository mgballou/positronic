/**
 * **"There is nothing to run", sent to a lane with eleven things to run.**
 *
 * His words, 23 September 21:35, stopping the run to land the fix: *"'there is
 * nothhing to run' is firing needlessly based on the additional lanes. we
 * should stop and fix that."*
 *
 * Run `2026-09-23-early-moba-world` is the measurement. The queue held thirteen
 * rows, eleven of them pending, and every pending row named the `claude` pool
 * through its own `agent` block. `claude` was full at 3 of 3. The log carries
 * 390 `run.no_room` refusals reading `at-the-pool-cap` and 261 reading
 * `precondition-unmet`, and not one row that could not eventually start — the
 * pool frees a slot, or the task an `after` names finishes, and the row starts
 * on the next tick with nobody involved.
 *
 * Two separate things made it ask anyway, and both are here:
 *
 * - The Codex pools read as having room. `codex_usage.py` prints two windows
 *   and `codexBudgetReader` took only the 5h one: 11%, against a 7d window at
 *   **95%** and a `ceilingPct` of 95. Every `pool.budget_read` for a Codex pool
 *   that night says `percent: 11`. `pool-budget.test.ts` holds that half.
 * - A standing pool was on its own enough to ask, whatever the pending rows
 *   were doing. That is the half here.
 *
 * Each ask is a whole-context turn at the desk, and it went twice.
 */

import { describe, expect, it } from 'vitest'

import { decide, underfilledPools } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState } from '../src/event.js'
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
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const NOW = instant(1_790_211_645_415)

/** A five-hour window with room, so nothing here turns on the money path. */
const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(24),
    resetFace: clockFace('11:20pm'),
    readAt: NOW,
    source: paneId('wC:p1'),
    paneState: 'working' as const,
  },
]

/** `assistant.config.json` as the night ran it. */
const POOLS = {
  codex: { concurrency: 3, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  'codex-luna': {
    concurrency: 3,
    parent: 'codex',
    budget: { shape: 'window' as const, ceilingPct: percent(95) },
  },
  'codex-heavy': {
    concurrency: 1,
    parent: 'codex',
    budget: { shape: 'window' as const, ceilingPct: percent(95) },
  },
  'codex-astra': {
    concurrency: 1,
    parent: 'codex',
    budget: { shape: 'window' as const, ceilingPct: percent(95) },
  },
  claude: { concurrency: 3, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  gateway: { concurrency: 1, budget: { shape: 'seat' as const } },
}

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(600)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: {
    default: {},
    byClass: {
      render: [
        { kind: 'codex' as const, model: 'gpt-6-luna', pool: 'codex-luna', waitMinutes: 20 },
        { model: 'claude-opus-4-6[1m]', pool: 'claude' },
      ],
      code: [
        {
          model: 'claude-opus-5-5[1m]',
          effort: 'high' as const,
          pool: 'claude',
          waitMinutes: 8,
        },
        { kind: 'codex' as const, model: 'gpt-6-luna', pool: 'codex-luna' },
      ],
    },
  },
  pools: POOLS,
}

/** The rows as the midnight queue writes them: their own `agent`, pinned to claude. */
const row = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(9.5),
  minutes: mins(120),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  class: 'code',
  agent: { model: 'claude-opus-5', effort: 'medium' as const, pool: 'claude' },
  ...over,
})

/** Three on Claude, which is the pool full. */
const RUNNING = [
  'dm-backstage-models',
  'playlist-me-ready-to-merge',
  'suivre-glass-tab-bar-pr',
].map((id) => ({
  task: row(id),
  pane: paneId(`${id}:pane`),
  since: NOW,
  pool: 'claude',
  chainIndex: 0,
  waitedSeconds: 0,
}))

/** Every Codex window at 95 against a ceiling of 95, which is what the 7d one said. */
const CODEX_SPENT = {
  codex: { shape: 'window' as const, percent: spentShare(95) },
  'codex-luna': { shape: 'window' as const, percent: spentShare(95) },
  'codex-heavy': { shape: 'window' as const, percent: spentShare(95) },
  'codex-astra': { shape: 'window' as const, percent: spentShare(95) },
  claude: { shape: 'window' as const, percent: spentShare(24) },
}

/** Two of the eleven, as they were written: one plain, one behind an `after`. */
const PENDING = [
  row('cd-land-the-loose-work'),
  row('cd-moba-camera-rig-2'),
  row('cd-arena-anywhere-check', {
    preconditions: [{ kind: 'after', tasks: [taskId('cd-moba-camera-rig-2')] }],
  }),
  row('core-early-start-is-the-night'),
]

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  poolReadings: CODEX_SPENT,
  queue: [...PENDING, ...RUNNING.map((r) => r.task)],
  started: RUNNING.map((r) => r.task.id),
  running: RUNNING,
  ...over,
})

const asks = (out: ReturnType<typeof decide>): boolean =>
  out.commands.some((c) => c.kind === 'wake' && c.prompt === 'queue-empty')

describe('the night that asked for work it already had', () => {
  it('leaves a pool alone whose window is at its ceiling', () => {
    // 95 against a ceilingPct of 95 is over, by the same `>=` `overWeekCap`
    // uses. Nothing here can take a row, so nothing here is under-filled.
    const named = underfilledPools(state(), NOW).map((u) => u.pool)
    expect(named).not.toContain('codex')
    expect(named).not.toContain('codex-luna')
    expect(named).not.toContain('codex-heavy')
    expect(named).not.toContain('codex-astra')
  })

  it('leaves a child alone whose parent is at its ceiling, on the child’s own reading', () => {
    // A child carries its own reading, so `readingForPool` never walks up to
    // the parent's. The parent is still the outer limit: under its ceiling the
    // child cannot start anything either.
    const childHasRoom = state({
      poolReadings: {
        ...CODEX_SPENT,
        'codex-luna': { shape: 'window' as const, percent: spentShare(4) },
      },
    })
    expect(underfilledPools(childHasRoom, NOW).map((u) => u.pool)).not.toContain('codex-luna')
  })

  it('holds the question while a pending row waits on the full claude pool', () => {
    // The whole of tonight: claude full at 3 of 3, every Codex window spent,
    // and four pending rows that will start by themselves. `gateway` is standing
    // and is still the only pool `underfilledPools` names — a standing pool is
    // no longer on its own a reason to ask.
    expect(underfilledPools(state(), NOW).map((u) => u.pool)).toEqual(['gateway'])
    expect(asks(decide(state(), NOW))).toBe(false)
    expect(asks(decide(state({ phase: 'feed-queue' }), NOW))).toBe(false)
  })

  it('holds the question for a row waiting only on an unmet `after`', () => {
    // One slot free, so nothing waits on the pool. `cd-arena-anywhere-check` is
    // behind `cd-moba-camera-rig-2`, which is pending and will resolve.
    const oneFree = state({
      queue: [
        PENDING[2] as Task,
        PENDING[1] as Task,
        ...RUNNING.slice(0, 2).map((r) => r.task),
      ],
      started: RUNNING.slice(0, 2).map((r) => r.task.id),
      running: RUNNING.slice(0, 2),
    })
    expect(asks(decide(oneFree, NOW))).toBe(false)
  })

  it('asks when the `after` names a task this run will never finish', () => {
    // A wait with no end is a question for the desk, which is the line between
    // this and the case above. Nothing in the queue is called `never-queued`.
    const orphaned = state({
      queue: [
        row('cd-arena-anywhere-check', {
          preconditions: [{ kind: 'after', tasks: [taskId('never-queued')] }],
        }),
        ...RUNNING.slice(0, 2).map((r) => r.task),
      ],
      started: RUNNING.slice(0, 2).map((r) => r.task.id),
      running: RUNNING.slice(0, 2),
    })
    expect(asks(decide(orphaned, NOW))).toBe(true)
  })

  it('asks when the queue has nothing pending at all', () => {
    // The lane-wide reading, untouched. This is the case `queue-empty` is for.
    const drained = state({ queue: RUNNING.map((r) => r.task) })
    expect(asks(decide(drained, NOW))).toBe(true)
  })

  it('asks again once the waiting rows have started', () => {
    // The predicate is a live read every tick, so the hold lifts by itself
    // rather than being remembered — `askAgain`'s contract.
    const cleared = state({
      queue: [...PENDING, ...RUNNING.map((r) => r.task)],
      started: [...RUNNING.map((r) => r.task.id), ...PENDING.map((t) => t.id)],
    })
    expect(asks(decide(cleared, NOW))).toBe(true)
  })
})
