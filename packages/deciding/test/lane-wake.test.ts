import { describe, expect, it } from 'vitest'

import { LANE_WAKE_KINDS, wakeFor } from '../src/lane-wake.js'

describe('lane wake selection', () => {
  it('keeps the shipped wake for each built-in lane', () => {
    expect(wakeFor('midnight')).toBe('midnight-wake')
    expect(wakeFor('noon')).toBe('noon-wake')
  })

  it('uses an explicit wake before the built-in lane mapping', () => {
    expect(wakeFor('midnight', 'lane-wake')).toBe('lane-wake')
  })

  it('gives an unfamiliar lane the generic lane wake', () => {
    expect(wakeFor('evening')).toBe('lane-wake')
    expect(LANE_WAKE_KINDS).toContain(wakeFor('evening'))
  })
})
