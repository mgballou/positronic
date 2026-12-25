/**
 * Conflict row B: lane against handoff. One pool admits both, and a handoff's
 * spend shows in the lane's budget (proposal 007, row B).
 */

import { describe, expect, it } from 'vitest'

import { admitWorkRecord, integrationLanePool, laneSpendDollars } from '../../src/index.js'
import { work } from './work.js'

describe('B: a handoff spends the window a lane planned for', () => {
  it('counts the handoff against the lane budget beside the lane rows', () => {
    const row = admitWorkRecord(integrationLanePool('night', 5), work('row-1', 'run', 3))
    if (row.kind !== 'admitted') throw new Error('the lane row was refused')

    const handoff = admitWorkRecord(row.pool, work('handoff-1', 'handoff', 2))

    expect(handoff).toMatchObject({ kind: 'admitted', spentDollars: 5, remainingDollars: 0 })
    if (handoff.kind === 'admitted') expect(laneSpendDollars(handoff.pool)).toBe(5)
  })

  it('refuses a handoff that would overspend what the lane rows left', () => {
    const row = admitWorkRecord(integrationLanePool('night', 5), work('row-1', 'run', 4))
    if (row.kind !== 'admitted') throw new Error('the lane row was refused')

    expect(admitWorkRecord(row.pool, work('handoff-1', 'handoff', 2))).toMatchObject({
      kind: 'refused',
      reason: 'over-budget',
      spentDollars: 4,
    })
  })

  it('refuses a lane row that a handoff left no room for', () => {
    const handoff = admitWorkRecord(integrationLanePool('night', 5), work('handoff-1', 'handoff', 4))
    if (handoff.kind !== 'admitted') throw new Error('the handoff was refused')

    expect(admitWorkRecord(handoff.pool, work('row-1', 'run', 2))).toMatchObject({
      kind: 'refused',
      reason: 'over-budget',
    })
  })
})
