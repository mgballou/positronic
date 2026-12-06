/**
 * **`queue-empty` names a child pool as free only when every pool above it has
 * a slot free too.**
 *
 * Run `2026-10-01-midnight`, 1:36 AM: the prompt said *"codex-heavy (1 of 1
 * free), codex-astra (1 of 1 free)"* while `codex`, their parent with 5 slots,
 * had none, because `codex-luna` rows filled it. A row written for either child
 * could not start, and the desk answered three prompts about those two slots.
 */

import { describe, expect, it } from 'vitest'

import { underfilledPools } from '../src/decide.js'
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
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const NOW = instant(1_790_051_000_000)

const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('wZP:p1'),
    paneState: 'working' as const,
  },
]

const WINDOW = { shape: 'window' as const, ceilingPct: percent(95) }

const POOLS = {
  claude: { concurrency: 2, budget: WINDOW },
  codex: { concurrency: 5, budget: WINDOW },
  'codex-luna': { concurrency: 5, parent: 'codex', budget: WINDOW },
  'codex-heavy': { concurrency: 1, parent: 'codex', budget: WINDOW },
  'codex-astra': { concurrency: 1, parent: 'codex', budget: WINDOW },
}

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(420)),
  concurrency: 9,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: POOLS,
}

const row = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  class: 'code',
})

const working = (id: string, pool: string) => ({
  task: row(id),
  pane: paneId(`${id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

const stateWith = (running: ReturnType<typeof working>[]): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue: running.map((r) => r.task),
  started: running.map((r) => r.task.id),
  running,
})

const lunas = (n: number) =>
  Array.from({ length: n }, (_, i) => working(`luna-${i}`, 'codex-luna'))

describe('queue-empty and a pool under a full parent', () => {
  it('lists no child when the parent is full and the children are empty', () => {
    const names = underfilledPools(
      stateWith([...lunas(5), working('c1', 'claude'), working('c2', 'claude')]),
      NOW,
    ).map((u) => u.pool)
    expect(names).not.toContain('codex-heavy')
    expect(names).not.toContain('codex-astra')
  })

  it('lists the child when the parent has room', () => {
    const names = underfilledPools(
      stateWith([...lunas(3), working('c1', 'claude'), working('c2', 'claude')]),
      NOW,
    ).map((u) => [u.pool, u.free])
    expect(names).toContainEqual(['codex-heavy', 1])
    expect(names).toContainEqual(['codex-astra', 1])
  })

  it('counts a child free as the least of its own and every ancestor’s room', () => {
    // `codex` holds 5: one heavy row and three luna rows leave it one. `codex-luna`
    // has two of its own five free, but the parent has one, so one row can start.
    const found = underfilledPools(
      stateWith([
        working('h1', 'codex-heavy'),
        ...lunas(3),
        working('c1', 'claude'),
        working('c2', 'claude'),
      ]),
      NOW,
    )
    expect(found.find((u) => u.pool === 'codex-luna')?.free).toBe(1)
    expect(found.find((u) => u.pool === 'codex-astra')?.free).toBe(1)
  })
})
