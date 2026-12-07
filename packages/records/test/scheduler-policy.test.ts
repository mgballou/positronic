import { describe, expect, it } from 'vitest'

import { lanePoolConcurrency, poolAdmissionConcurrency } from '../src/scheduler-policy.js'

describe('poolAdmissionConcurrency', () => {
  it('uses an explicit pool cap above the scheduler default', () => {
    expect(poolAdmissionConcurrency(4, undefined, 2)).toBe(4)
  })

  it('uses a run override in place of the pool and scheduler defaults', () => {
    expect(poolAdmissionConcurrency(4, 3, 2)).toBe(3)
    expect(poolAdmissionConcurrency(undefined, 4, 2)).toBe(4)
  })

  it('uses the scheduler default only when neither pool nor lane specifies a cap', () => {
    expect(poolAdmissionConcurrency(undefined, undefined, 2)).toBe(2)
    expect(poolAdmissionConcurrency(undefined, undefined, undefined)).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('bounds a regular lane cap by a configured pool cap before admission', () => {
    expect(lanePoolConcurrency(4, 3)).toBe(3)
    expect(lanePoolConcurrency(4, 6)).toBe(4)
    expect(lanePoolConcurrency(undefined, 4)).toBe(4)
  })
})
