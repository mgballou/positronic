/**
 * Conflict row E: handoff against provider. A handoff on a provider whose
 * window the night needs goes through the same pool admission as a lane row
 * (proposal 007, row E). Codex is one pool for every model of it.
 */

import type { LaneQueue, QueueRow } from '@positronic/records'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { admitWorkRecord, integrationLanePool, laneQueueRepository } from '../../src/index.js'
import { useRoot } from '../helpers.js'
import { work } from './work.js'

const box = useRoot()
const at = (): string => join(box.root, 'lane-queue.json')
const queueRow = (id: string, model: string): QueueRow => ({
  id,
  budget: 1,
  minutes: 15,
  lock: null,
  project: id,
  lane: 'night',
  brief: `briefs/${id}.md`,
  agent: { model },
})

describe('E: a handoff spends its provider window through the pool', () => {
  it('charges every handoff on one provider to one pool, whatever model it runs', () => {
    let pool = integrationLanePool('codex-night', 6)
    for (const id of ['astra', 'luna', 'sol']) {
      const result = admitWorkRecord(pool, work(id, 'handoff', 2, 'codex-night'))
      if (result.kind !== 'admitted') throw new Error(`${id} was refused`)
      pool = result.pool
    }

    expect(admitWorkRecord(pool, work('fourth', 'handoff', 1, 'codex-night'))).toMatchObject({
      kind: 'refused',
      reason: 'over-budget',
      spentDollars: 6,
    })
  })

  it('refuses the same handoff twice, so it cannot spend the window twice', () => {
    const first = admitWorkRecord(integrationLanePool('codex-night', null), work('h', 'handoff', 1, 'codex-night'))
    if (first.kind !== 'admitted') throw new Error('the handoff was refused')

    expect(admitWorkRecord(first.pool, work('h', 'handoff', 1, 'codex-night'))).toMatchObject({
      kind: 'refused',
      reason: 'duplicate',
    })
  })
})

describe('E: a family inside the pool', () => {
  it('refuses a written queue that starts more rows of a capped family than its cap', async () => {
    const queues = laneQueueRepository([{ name: 'night', on: true, familyCaps: { sol: 1 } }])
    const queue: LaneQueue = { rows: [queueRow('one', 'sol@6.1'), queueRow('two', 'sol@6.1')] }

    await expect(queues.write(at(), queue)).rejects.toThrow(/family sol.*cap is 1/)
  })
})
