import { describe, expect, it } from 'vitest'

import { effectivePoolCaps, formatPoolCaps } from '../src/pool-cap.js'

const config = {
  pools: { codex: { concurrency: 4 }, claude: { concurrency: 3 } },
  lanes: [
    { name: 'night', at: '00:00', on: true, concurrency: 5, poolCaps: { codex: 2 } },
    { name: 'day', at: '08:00', on: true, concurrency: 5 },
  ],
} as never

describe('pool capacity controls', () => {
  it('shows the lower effective cap and the setting that limits it', () => {
    expect(effectivePoolCaps(config)).toEqual([
      { lane: 'night', pool: 'codex', cap: 2, limitedBy: 'lanes[night].poolCaps.codex' },
      { lane: 'night', pool: 'claude', cap: 3, limitedBy: 'pools.claude.concurrency' },
      { lane: 'night', pool: 'agy', cap: 1, limitedBy: 'scheduler.defaults.pools.agy' },
      { lane: 'day', pool: 'codex', cap: 4, limitedBy: 'pools.codex.concurrency' },
      { lane: 'day', pool: 'claude', cap: 3, limitedBy: 'pools.claude.concurrency' },
      { lane: 'day', pool: 'agy', cap: 1, limitedBy: 'scheduler.defaults.pools.agy' },
    ])
    expect(formatPoolCaps(config)).toContain('codex 2 (lanes[night].poolCaps.codex)')
  })

  it('includes every parent pool cap in a child pool effective cap', () => {
    const nested = {
      pools: { codex: { concurrency: 4 }, 'codex-luna': { concurrency: 3, parent: 'codex' } },
      lanes: [{ name: 'night', at: '00:00', on: true, concurrency: 5, poolCaps: { codex: 2 } }],
    } as never
    expect(effectivePoolCaps(nested).filter((item) => item.pool.startsWith('codex'))).toEqual([
      { lane: 'night', pool: 'codex', cap: 2, limitedBy: 'lanes[night].poolCaps.codex' },
      { lane: 'night', pool: 'codex-luna', cap: 2, limitedBy: 'lanes[night].poolCaps.codex' },
    ])
  })

  it('reports explicit pool concurrency above scheduler defaults and applies lane concurrency', () => {
    const configured = {
      pools: { codex: { concurrency: 4 } },
      lanes: [
        { name: 'wide', at: '00:00', on: true, concurrency: 5 },
        { name: 'narrow', at: '08:00', on: true, concurrency: 1 },
      ],
    } as never
    const caps = effectivePoolCaps(configured)
    expect(caps).toContainEqual({ lane: 'wide', pool: 'codex', cap: 4, limitedBy: 'pools.codex.concurrency' })
    expect(caps).toContainEqual({ lane: 'wide', pool: 'claude', cap: 2, limitedBy: 'scheduler.defaults.pools.claude' })
    expect(caps).toContainEqual({ lane: 'narrow', pool: 'codex', cap: 1, limitedBy: 'lanes[narrow].concurrency' })
  })
})
