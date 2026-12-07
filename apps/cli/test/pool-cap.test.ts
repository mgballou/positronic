import { describe, expect, it } from 'vitest'

import { effectivePoolCaps, formatPoolCaps } from '../src/pool-cap.js'

const config = {
  pools: { codex: { concurrency: 4 }, claude: { concurrency: 3 } },
  lanes: [
    { name: 'night', at: '00:00', on: true, poolCaps: { codex: 2 } },
    { name: 'day', at: '08:00', on: true },
  ],
} as never

describe('pool capacity controls', () => {
  it('shows the lower effective cap and the setting that limits it', () => {
    expect(effectivePoolCaps(config)).toEqual([
      { lane: 'night', pool: 'codex', cap: 2, limitedBy: 'lanes[night].poolCaps.codex' },
      { lane: 'night', pool: 'claude', cap: 3, limitedBy: 'pools.claude.concurrency' },
      { lane: 'day', pool: 'codex', cap: 4, limitedBy: 'pools.codex.concurrency' },
      { lane: 'day', pool: 'claude', cap: 3, limitedBy: 'pools.claude.concurrency' },
    ])
    expect(formatPoolCaps(config)).toContain('codex 2 (lanes[night].poolCaps.codex)')
  })

  it('includes every parent pool cap in a child pool effective cap', () => {
    const nested = {
      pools: { codex: { concurrency: 4 }, 'codex-luna': { concurrency: 3, parent: 'codex' } },
      lanes: [{ name: 'night', at: '00:00', on: true, poolCaps: { codex: 2 } }],
    } as never
    expect(effectivePoolCaps(nested)).toEqual([
      { lane: 'night', pool: 'codex', cap: 2, limitedBy: 'lanes[night].poolCaps.codex' },
      { lane: 'night', pool: 'codex-luna', cap: 2, limitedBy: 'lanes[night].poolCaps.codex' },
    ])
  })
})
