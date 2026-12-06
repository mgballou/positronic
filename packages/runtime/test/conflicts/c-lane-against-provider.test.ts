/**
 * Conflict row C: lane against provider. A pool belongs to one integration
 * lane, so a lane's refill cannot spend a pool another lane reserved
 * (proposal 007, row C). The other half, one pool's line stopping
 * that pool and not the lane, is guarded in packages/deciding.
 */

import { describe, expect, it } from 'vitest'

import { admitWorkRecord, integrationLanePool } from '../../src/index.js'
import { work } from './work.js'

describe('C: a pool belongs to one integration lane', () => {
  it('refuses the noon lane work on the night lane pool', () => {
    const night = integrationLanePool('night', null)

    expect(admitWorkRecord(night, work('noon-row', 'run', 1, 'noon'))).toMatchObject({
      kind: 'refused',
      reason: 'wrong-lane',
    })
  })

  it('keeps a refused record out of the pool and its spend', () => {
    const night = integrationLanePool('night', 10)
    const refused = admitWorkRecord(night, work('noon-row', 'run', 4, 'noon'))
    const next = admitWorkRecord(night, work('night-row', 'run', 4, 'night'))

    expect(refused.kind).toBe('refused')
    expect(next).toMatchObject({ kind: 'admitted', spentDollars: 4 })
  })

  it('refuses work that names no lane, so it cannot spend a lane pool unseen', () => {
    expect(
      admitWorkRecord(integrationLanePool('night', null), work('free', 'chat', 1, null)),
    ).toMatchObject({ kind: 'refused', reason: 'wrong-lane' })
  })
})
