/**
 * **A pool with a dollar meter and no agent slots.** It shows a prepaid balance
 * beside the agent pools and takes no work: it is benched by construction, so it
 * is in no runner chain, is never free, and counts for nothing when the engine
 * asks whether every pool is spent.
 */

import { describe, expect, it } from 'vitest'

import { lanePools, PoolsConfig } from '../src/config.js'
import { decide, underfilledPools } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState } from '../src/event.js'
import { governsFacts } from '../src/governs.js'
import { poolCreditOf } from '../src/pool-reader.js'
import { ReadModelV1, ReadModelV2, readModelOf } from '../src/read-model.js'
import { clockFace, costPerPoint, dollars, instant, mins, paneId, percent, taskId, zone } from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import { isBenched } from '../src/task-agent.js'

const NOW = instant(1_790_051_000_000)
const WINDOW = { shape: 'window' as const, ceilingPct: percent(95) }
const METERED = { shape: 'metered' as const, reader: { command: ['read-credit'] } }
const CREDIT = { concurrency: 0, budget: METERED }

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(420)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: { claude: { concurrency: 2, budget: WINDOW }, 'api-credit': CREDIT },
}

const row = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  class: 'code',
  ...over,
})

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: [{ kind: 'reading', percent: percent(20), resetFace: clockFace('5:00am'), readAt: NOW, source: paneId('wZP:p1'), paneState: 'working' }],
  ...over,
})

const starts = (out: ReturnType<typeof decide>) =>
  out.commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : []))

describe('a zero-slot pool in the config', () => {
  it('loads on a metered pool that names a reader', () => {
    expect(PoolsConfig.parse({ 'api-credit': CREDIT })['api-credit']).toEqual(CREDIT)
  })

  it.each([
    ['no budget', { concurrency: 0 }],
    ['a seat', { concurrency: 0, budget: { shape: 'seat' } }],
    ['a window', { concurrency: 0, budget: WINDOW }],
    ['a meter with no reader', { concurrency: 0, budget: { shape: 'metered' } }],
  ])('is a held pool, not a meter, with %s', (_, pool) => {
    const pools = PoolsConfig.parse({ held: pool })
    expect(isBenched('held', pools)).toBe(false)
    expect(lanePools(pools, { pools: { held: 3 } })).toMatchObject({ held: { concurrency: 3 } })
  })

  it('is refused with a negative count', () => {
    expect(PoolsConfig.safeParse({ 'api-credit': { concurrency: -1, budget: METERED } }).success).toBe(false)
  })

  it('keeps no slots under a lane cap', () => {
    expect(lanePools(SEED.pools!, { pools: { 'api-credit': 3, claude: 1 } })).toMatchObject({
      claude: { concurrency: 1 },
      'api-credit': { concurrency: 0 },
    })
  })
})

describe('a zero-slot pool in a run', () => {
  it('refuses a row that names it, and starts the row beside it', () => {
    const out = decide(state({ queue: [row('spend-credit', { agent: { kind: 'claude', pool: 'api-credit' } }), row('a-claude-row')] }), NOW)
    expect(starts(out)).toEqual(['a-claude-row'])
    expect(out.events).toContainEqual(expect.objectContaining({ task: taskId('spend-credit'), why: 'pool-benched' }))
  })

  it('refuses a row for a pool under it', () => {
    const out = decide(state({
      pools: { 'api-credit': CREDIT, child: { concurrency: 1, parent: 'api-credit' } },
      queue: [row('under-credit', { agent: { kind: 'claude', pool: 'child' } })],
    }), NOW)
    expect(starts(out)).toEqual([])
  })

  it('is never offered as free', () => {
    expect(underfilledPools(state(), NOW).map((pool) => pool.pool)).toEqual(['claude'])
  })

  it('is left out of the pool lines an empty queue names', () => {
    const facts = governsFacts(state(), NOW)
    expect(facts).toContain('claude')
    expect(facts).not.toContain('api-credit')
  })

  it('reads as no table when the table holds only meters', () => {
    const only = state({ pools: { 'api-credit': CREDIT }, queue: [row('a-claude-row')] })
    expect(starts(decide(only, NOW))).toEqual(['a-claude-row'])
    expect(governsFacts(state({ pools: { 'api-credit': CREDIT } }), NOW)).not.toContain('api-credit')
  })
})

describe('a table of meters alone, with a row too long for the cutoff', () => {
  it('has a free seat, so the run says nothing fits', () => {
    const out = decide(state({ pools: { 'api-credit': CREDIT }, deadline: instant(NOW + mins(60)), queue: [row('long', { minutes: mins(90) })] }), NOW)
    expect(out.events).toContainEqual(expect.objectContaining({ kind: 'run.nothing_fits', by: 'the-deadline' }))
  })
})

describe('a table that declares no pool at all', () => {
  it('still has no free seat, as before meters', () => {
    const out = decide(state({ pools: {}, deadline: instant(NOW + mins(60)), queue: [row('long', { minutes: mins(90) })] }), NOW)
    expect(out.events.map((event) => event.kind)).not.toContain('run.nothing_fits')
  })
})

describe('a zero-slot pool in the read model', () => {
  it('passes both published schemas, its cap of zero included', () => {
    const model: unknown = JSON.parse(JSON.stringify(readModelOf(state())))
    expect(ReadModelV1.parse(model).pools.configuration?.['api-credit']).toMatchObject({ concurrency: 0, budget: { shape: 'metered' } })
    const v2 = { ...(model as object), version: 2, effectivePoolCaps: [{ lane: 'night', pool: 'api-credit', cap: 0, limitedBy: 'pools.api-credit.concurrency', familyCaps: null }] }
    expect(ReadModelV2.safeParse(v2).error).toBeUndefined()
  })
})

describe('what a credit reader prints', () => {
  it.each([
    [{ leftUsd: 12.5 }, 12.5],
    [{ leftUsd: 0 }, 0],
    [{ leftUsd: -1.2 }, -1.2],
    [{ leftUsd: 12.5, stale: false }, 12.5],
    [{ leftUsd: 12.5, stale: true }, null],
    [{ leftUsd: 12.5, stale: 'an hour old' }, null],
    [{ leftUsd: '12.5' }, null],
    [{ leftUsd: Number.NaN }, null],
    [{}, null],
    [[12.5], null],
    [null, null],
  ])('reads %j as %j', (print, left) => {
    expect(poolCreditOf(print)).toBe(left)
  })
})
