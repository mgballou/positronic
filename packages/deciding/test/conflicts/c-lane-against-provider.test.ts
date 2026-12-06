/**
 * Conflict row C, the pool line: one pool reaching its line stops that pool,
 * not the lane (proposal 007, row C). A spent
 * Claude window holds only the rows that would spend it, so a gateway row beside
 * them still starts. A lane may opt in to ending on a pool with `endsWith`
 *; with none, the line holds its own pool alone. The pool-belongs-to-one-lane
 * half of row C is in packages/runtime.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../../src/decide.js'
import type { RunSeed, RunState } from '../../src/event.js'
import { EMPTY_RUN_STATE } from '../../src/event.js'
import type { PoolBudgetReading } from '../../src/pool-budget.js'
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
} from '../../src/primitives.js'
import type { Task } from '../../src/queue.js'
import type { WindowReading } from '../../src/window.js'

const NOW = instant(Date.UTC(2026, 8, 2, 16, 0))
const DEADLINE = instant(Date.UTC(2026, 8, 2, 22, 0))

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: DEADLINE,
  concurrency: 4,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: {
    default: {},
    byClass: {
      relay: { model: 'relay-5.3', pool: 'gateway' },
      probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
    },
  },
  pools: {
    claude: { concurrency: 3, budget: { shape: 'window', ceilingPct: 95 } },
    gateway: { concurrency: 2, budget: { shape: 'seat' } },
  },
}

const reading: WindowReading = {
  kind: 'reading',
  percent: percent(20),
  resetFace: clockFace('5:00pm'),
  weekPercent: null,
  readAt: NOW,
  source: paneId('wG:p1'),
  paneState: 'working',
}

const row = (id: string, cls: string): Task => ({
  id: taskId(id),
  budget: dollars(2),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
  class: cls,
})

const claudeSpent = (spent: number): PoolBudgetReading => ({ shape: 'window', percent: spentShare(spent) })

const starts = (queue: readonly Task[], spent: number): string[] => {
  const state: RunState = {
    ...EMPTY_RUN_STATE(SEED),
    phase: 'dispatching',
    readings: [reading],
    poolReadings: { claude: claudeSpent(spent) },
    startedAt: instant(NOW - mins(30)),
    queue: [...queue],
  }
  return decide(state, NOW).commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : []))
}

describe('C: a pool at its line holds that pool and not the lane', () => {
  const queue = [row('claude-row', 'probe'), row('relay-row', 'relay')]

  it('starts the gateway row and holds the Claude row while Claude is at its line', () => {
    expect(starts(queue, 96)).toEqual(['relay-row'])
  })

  it('starts both rows while Claude is under its line', () => {
    expect(starts(queue, 20).sort()).toEqual(['claude-row', 'relay-row'])
  })

  it('starts nothing when only the spent pool has rows', () => {
    expect(starts([row('claude-row', 'probe')], 96)).toEqual([])
  })
})
