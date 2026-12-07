import { describe, expect, it } from 'vitest'

import { effectivePoolConcurrency } from '../src/scheduler-policy.js'

describe('effectivePoolConcurrency', () => {
  it('uses an explicit pool cap above the scheduler default', () => {
    expect(effectivePoolConcurrency(4, undefined, 2)).toBe(4)
  })

  it('uses a lane cap bounded by an explicit pool cap, and lets it override the default', () => {
    expect(effectivePoolConcurrency(4, 3, 2)).toBe(3)
    expect(effectivePoolConcurrency(undefined, 4, 2)).toBe(4)
  })

  it('uses the scheduler default only when neither pool nor lane specifies a cap', () => {
    expect(effectivePoolConcurrency(undefined, undefined, 2)).toBe(2)
    expect(effectivePoolConcurrency(undefined, undefined, undefined)).toBe(Number.MAX_SAFE_INTEGER)
  })
})
