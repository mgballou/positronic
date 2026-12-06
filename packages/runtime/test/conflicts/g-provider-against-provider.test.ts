/**
 * Conflict row G: lanes sharing one provider pool share its model-family cap.
 */

import type { LaneQueue, QueueRow } from '@positronic/records'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { laneQueueRepository } from '../../src/index.js'
import { useRoot } from '../helpers.js'
import { sharedCodexSolLanes } from '../../../../test/fixtures/provider-pool.js'

const box = useRoot()

it('G: refuses a cross-lane queue write that exceeds a shared pool family cap', async () => {
  const queues = laneQueueRepository([
    ...sharedCodexSolLanes,
  ])
  const row = (id: string, lane: string): QueueRow => ({
    id,
    budget: 1,
    minutes: 15,
    lock: null,
    project: id,
    lane,
    brief: `briefs/${id}.md`,
    agent: { model: 'sol@6.1' },
  })
  const queue: LaneQueue = { rows: [row('night-sol', 'night'), row('noon-sol', 'noon')] }

  await expect(queues.write(join(box.root, 'lane-queue.json'), queue)).rejects.toThrow(/codex.*family sol.*cap is 1/)
})
