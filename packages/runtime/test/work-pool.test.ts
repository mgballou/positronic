import type { WorkRecord } from '@positronic/records'
import { describe, expect, it } from 'vitest'

import type { IntegrationLanePool, PoolUpdate } from '../src/index.js'
import {
  admitWorkRecord,
  integrationLanePool,
  laneSpendDollars,
  moveWork,
  poolStatus,
  recordWorkCost,
} from '../src/index.js'

const work = (
  id: string,
  origin: WorkRecord['origin'],
  dollars: number | null,
  integrationLane = 'night',
): WorkRecord => {
  const base = {
    id,
    repo: '/tmp/positronic',
    brief: `briefs/${id}.md`,
    harness: 'codex',
    integrationLane,
    model: { requested: null, resolved: 'gpt', resolution: 'configured' },
    returnAddress: null,
    state: 'working',
    createdAt: '2026-10-10T01:00:00-04:00',
    cost: { dollars, tokens: null },
    sentinel: null,
  } as const
  if (origin === 'ask') return { ...base, origin, ask: { prompt: `Ask ${id}`, answer: null } }
  if (origin === 'handoff') return {
    ...base,
    origin,
    returnAddress: { role: 'chat', instance: 'day-job' },
    handoff: { sessionId: null, stops: [], completedStops: [], atStop: null, lastReply: null, failure: null, reports: [] },
  }
  return { ...base, origin }
}

describe('integration lane work pool', () => {
  it('admits spend exactly at the lane budget', () => {
    const result = admitWorkRecord(
      integrationLanePool('night', 4),
      work('at-limit', 'handoff', 4),
    )

    expect(result).toMatchObject({
      kind: 'admitted',
      spentDollars: 4,
      remainingDollars: 0,
    })
  })

  it('counts an empty pool as zero spend', () => {
    expect(laneSpendDollars(integrationLanePool('night', 0))).toBe(0)
  })

  it('admits work with unknown cost while the lane has budget left', () => {
    const result = admitWorkRecord(
      integrationLanePool('night', 1),
      work('unknown-cost', 'handoff', null),
    )

    expect(result).toMatchObject({ kind: 'admitted', spentDollars: 0, remainingDollars: 1 })
  })

  it('refuses work with unknown cost once the lane has nothing left', () => {
    expect(admitWorkRecord(
      integrationLanePool('night', 0),
      work('unknown-cost', 'handoff', null),
    )).toMatchObject({ kind: 'refused', reason: 'over-budget', spentDollars: 0 })
  })

  it('holds the own budget of unknown-cost work in reserve until it is measured', () => {
    const reserved = admitted(integrationLanePool('night', 5), {
      ...work('capped', 'handoff', null),
      budgetDollars: 4,
    })
    expect(laneSpendDollars(reserved)).toBe(4)
    expect(admitWorkRecord(reserved, work('too-much', 'ask', 2))).toMatchObject({
      kind: 'refused', reason: 'over-budget', spentDollars: 4,
    })

    const measured = updated(recordWorkCost(reserved, 'capped', reading(1)))
    expect(laneSpendDollars(measured)).toBe(1)
    expect(admitWorkRecord(measured, work('fits-now', 'ask', 2)).kind).toBe('admitted')
  })

  it('admits every origin into one pool and charges handoff spend to its lane', () => {
    let pool = integrationLanePool('night', 10)
    for (const [id, origin, dollars] of [
      ['row-1', 'run', 1],
      ['handoff-1', 'handoff', 3],
      ['chat-1', 'chat', 2],
      ['ask-1', 'ask', 1],
    ] as const) {
      const result = admitWorkRecord(pool, work(id, origin, dollars))
      expect(result.kind).toBe('admitted')
      if (result.kind !== 'admitted') throw new Error('expected admission')
      pool = result.pool
    }

    expect(pool.records.map((record) => record.origin)).toEqual([
      'run', 'handoff', 'chat', 'ask',
    ])
    expect(laneSpendDollars(pool)).toBe(7)
    expect(admitWorkRecord(pool, work('over', 'handoff', 4))).toMatchObject({
      kind: 'refused', reason: 'over-budget', spentDollars: 7,
    })
  })

  it('refuses work from another lane and duplicate work ids', () => {
    const pool = integrationLanePool('night', null)
    const first = admitWorkRecord(pool, work('same', 'run', null))
    if (first.kind !== 'admitted') throw new Error('expected admission')

    expect(admitWorkRecord(first.pool, work('other-lane', 'ask', 0, 'noon'))).toMatchObject({
      kind: 'refused', reason: 'wrong-lane',
    })
    expect(admitWorkRecord(first.pool, work('same', 'handoff', 0))).toMatchObject({
      kind: 'refused', reason: 'duplicate',
    })
  })
})

const reading = (dollars: number | null, at = '2026-10-10T02:00:00-04:00') => ({
  at,
  dollars,
  tokens: null,
})

const admitted = (pool: IntegrationLanePool, record: WorkRecord): IntegrationLanePool => {
  const result = admitWorkRecord(pool, record)
  if (result.kind !== 'admitted') throw new Error(`expected admission, got ${result.reason}`)
  return result.pool
}

const updated = (result: PoolUpdate): IntegrationLanePool => {
  if (result.kind !== 'updated') throw new Error(`expected update, got ${result.reason}`)
  return result.pool
}

describe('spend measured after admission', () => {
  it('charges later readings against admitted work of every origin and governs the next admission', () => {
    let pool = integrationLanePool('night', 10)
    for (const [id, origin] of [
      ['row-1', 'run'],
      ['handoff-1', 'handoff'],
      ['chat-1', 'chat'],
      ['ask-1', 'ask'],
    ] as const) {
      pool = admitted(pool, work(id, origin, null))
    }
    expect(laneSpendDollars(pool)).toBe(0)

    for (const [id, dollars] of [['row-1', 1], ['handoff-1', 4], ['chat-1', 2], ['ask-1', 1]] as const) {
      pool = updated(recordWorkCost(pool, id, reading(dollars)))
    }
    expect(laneSpendDollars(pool)).toBe(8)
    expect(admitWorkRecord(pool, work('next', 'handoff', 3))).toMatchObject({
      kind: 'refused', reason: 'over-budget', spentDollars: 8,
    })
    expect(admitWorkRecord(pool, work('next', 'handoff', 2))).toMatchObject({
      kind: 'admitted', spentDollars: 10, remainingDollars: 0,
    })
  })

  it('keeps each reading on the record and charges the latest', () => {
    let pool = admitted(integrationLanePool('night', null), work('handoff-1', 'handoff', null))
    pool = updated(recordWorkCost(pool, 'handoff-1', reading(1, '2026-10-10T02:00:00-04:00')))
    pool = updated(recordWorkCost(pool, 'handoff-1', reading(3, '2026-10-10T03:00:00-04:00')))

    const [record] = pool.records
    expect(record?.cost).toEqual({ dollars: 3, tokens: null })
    expect(record?.costReadings?.map((r) => r.dollars)).toEqual([1, 3])
    expect(laneSpendDollars(pool)).toBe(3)
  })

  it('records spend past the budget and refuses unknown-cost work after it', () => {
    let pool = admitted(integrationLanePool('night', 2), work('handoff-1', 'handoff', null))
    const over = recordWorkCost(pool, 'handoff-1', reading(5))
    expect(over).toMatchObject({ kind: 'updated', spentDollars: 5, remainingDollars: -3 })
    pool = updated(over)

    expect(admitWorkRecord(pool, work('chat-1', 'chat', null))).toMatchObject({
      kind: 'refused', reason: 'over-budget',
    })
  })

  it('refuses a reading for unknown work or one below the last reading', () => {
    const pool = admitted(integrationLanePool('night', null), work('row-1', 'run', 2))

    expect(recordWorkCost(pool, 'missing', reading(1))).toMatchObject({
      kind: 'refused', reason: 'unknown-work',
    })
    expect(recordWorkCost(pool, 'row-1', reading(1))).toMatchObject({
      kind: 'refused', reason: 'cost-went-down', spentDollars: 2,
    })
    expect(recordWorkCost(pool, 'row-1', reading(null))).toMatchObject({
      kind: 'refused', reason: 'cost-went-down',
    })
  })
})

describe('the shared work lifecycle', () => {
  const queued = (id: string, origin: WorkRecord['origin']): WorkRecord => ({
    ...work(id, origin, null),
    state: 'queued',
  })

  it('takes every origin from queued through starting to an end, stamping start and finish', () => {
    let pool = integrationLanePool('night', null)
    const ends = [
      ['row-1', 'run', 'done'],
      ['handoff-1', 'handoff', 'failed'],
      ['chat-1', 'chat', 'stopped'],
      ['ask-1', 'ask', 'done'],
    ] as const
    for (const [id, origin] of ends) pool = admitted(pool, queued(id, origin))

    for (const [id, , end] of ends) {
      pool = updated(moveWork(pool, id, 'starting', '2026-10-10T01:05:00-04:00'))
      pool = updated(moveWork(pool, id, 'working', '2026-10-10T01:06:00-04:00'))
      pool = updated(moveWork(pool, id, end, '2026-10-10T02:00:00-04:00'))
    }

    expect(pool.records.map((r) => [r.origin, r.state, r.startedAt, r.finishedAt])).toEqual(
      ends.map(([, origin, end]) => [
        origin, end, '2026-10-10T01:05:00-04:00', '2026-10-10T02:00:00-04:00',
      ]),
    )
  })

  it('lets running work wait on a person and resume', () => {
    let pool = admitted(integrationLanePool('night', null), work('handoff-1', 'handoff', null))
    pool = updated(moveWork(pool, 'handoff-1', 'needs-person', '2026-10-10T01:30:00-04:00'))
    pool = updated(moveWork(pool, 'handoff-1', 'working', '2026-10-10T01:40:00-04:00'))

    expect(pool.records[0]?.state).toBe('working')
    expect(pool.records[0]?.finishedAt).toBeUndefined()
  })

  it('refuses a move the lifecycle does not allow, and any move after an end', () => {
    let pool = admitted(integrationLanePool('night', null), queued('row-1', 'run'))
    expect(moveWork(pool, 'row-1', 'done', '2026-10-10T01:05:00-04:00')).toMatchObject({
      kind: 'refused', reason: 'not-allowed',
    })

    pool = updated(moveWork(pool, 'row-1', 'stopped', '2026-10-10T01:05:00-04:00'))
    expect(moveWork(pool, 'row-1', 'starting', '2026-10-10T01:06:00-04:00')).toMatchObject({
      kind: 'refused', reason: 'not-allowed',
    })
    expect(moveWork(pool, 'missing', 'starting', '2026-10-10T01:06:00-04:00')).toMatchObject({
      kind: 'refused', reason: 'unknown-work',
    })
  })
})

describe('pool status by origin', () => {
  it('lists all four origins, with a handoff outside any lane row and chat work with its measured cost', () => {
    let pool = integrationLanePool('night', 10)
    pool = admitted(pool, work('row-1', 'run', 1))
    pool = admitted(pool, work('handoff-1', 'handoff', null))
    pool = admitted(pool, work('chat-1', 'chat', null))
    pool = updated(recordWorkCost(pool, 'chat-1', reading(2)))
    pool = updated(moveWork(pool, 'row-1', 'done', '2026-10-10T02:00:00-04:00'))

    expect(poolStatus(pool)).toEqual([
      { origin: 'run', work: 1, active: 0, chargedDollars: 1, unknownCost: 0 },
      { origin: 'handoff', work: 1, active: 1, chargedDollars: 0, unknownCost: 1 },
      { origin: 'chat', work: 1, active: 1, chargedDollars: 2, unknownCost: 0 },
      { origin: 'ask', work: 0, active: 0, chargedDollars: 0, unknownCost: 0 },
    ])
  })
})
