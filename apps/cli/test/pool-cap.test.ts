import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { questions, readConfig, writeConfig } from '../src/install-config.js'
import { effectivePoolCaps, formatPoolCaps, poolCapCommand } from '../src/pool-cap.js'

const config = {
  pools: { codex: { concurrency: 4 }, claude: { concurrency: 3 } },
  lanes: [
    { name: 'night', at: '00:00', on: true, concurrency: 5, poolCaps: { codex: 2 } },
    { name: 'day', at: '08:00', on: true, concurrency: 5 },
  ],
} as never

describe('pool capacity controls', () => {
  it('shows the lower effective cap and the setting that limits it', async () => {
    expect(effectivePoolCaps(config)).toEqual([
      { lane: 'night', pool: 'codex', cap: 2, limitedBy: 'lanes[night].poolCaps.codex', familyCaps: null },
      { lane: 'night', pool: 'claude', cap: 3, limitedBy: 'pools.claude.concurrency', familyCaps: null },
      { lane: 'night', pool: 'agy', cap: 1, limitedBy: 'scheduler.defaults.pools.agy', familyCaps: null },
      { lane: 'day', pool: 'codex', cap: 4, limitedBy: 'pools.codex.concurrency', familyCaps: null },
      { lane: 'day', pool: 'claude', cap: 3, limitedBy: 'pools.claude.concurrency', familyCaps: null },
      { lane: 'day', pool: 'agy', cap: 1, limitedBy: 'scheduler.defaults.pools.agy', familyCaps: null },
    ])
    expect(await formatPoolCaps(config)).toContain('codex 2 (lanes[night].poolCaps.codex)')
  })

  it('includes every parent pool cap in a child pool effective cap', () => {
    const nested = {
      pools: { codex: { concurrency: 4 }, 'codex-luna': { concurrency: 3, parent: 'codex' } },
      lanes: [{ name: 'night', at: '00:00', on: true, concurrency: 5, poolCaps: { codex: 2 } }],
    } as never
    expect(effectivePoolCaps(nested).filter((item) => item.pool.startsWith('codex'))).toEqual([
      { lane: 'night', pool: 'codex', cap: 2, limitedBy: 'lanes[night].poolCaps.codex', familyCaps: null },
      { lane: 'night', pool: 'codex-luna', cap: 2, limitedBy: 'lanes[night].poolCaps.codex', familyCaps: null },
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
    expect(caps).toContainEqual({ lane: 'wide', pool: 'codex', cap: 4, limitedBy: 'pools.codex.concurrency', familyCaps: null })
    expect(caps).toContainEqual({ lane: 'wide', pool: 'claude', cap: 2, limitedBy: 'scheduler.defaults.pools.claude', familyCaps: null })
    expect(caps).toContainEqual({ lane: 'narrow', pool: 'codex', cap: 1, limitedBy: 'lanes[narrow].concurrency', familyCaps: null })
  })

  it('states that weekly schedule caps own weekly lanes and reports family limits', async () => {
    const weekly = {
      pools: { codex: { concurrency: 4 } },
      lanes: [{ name: 'daily', at: '09:00', on: true, familyCaps: { sol: 1 }, weekly: { template: '/schedule.json', queue: '/queue.json' } }],
    } as never
    const caps = effectivePoolCaps(weekly, { daily: { codex: 2 } })
    expect(caps).toContainEqual({
      lane: 'daily', pool: 'codex', cap: null,
      limitedBy: 'weekly schedule owns caps (template default codex 2; occurrence exceptions may override; /schedule.json)', familyCaps: { sol: 1 },
    })
    const output = await formatPoolCaps(weekly)
    expect(output).toContain('daily: codex schedule-owned (weekly schedule owns caps')
    expect(output).toContain('family caps sol 1')
  })

  it('gives a dollar meter no slot, and says why', async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-pool-cap-'))
    try {
      const folder = join(root, 'instance')
      await mkdir(folder)
      const answers = ['nova', folder, 'codex', '', 'night@23:00-07:00']
      const base = await questions(async () => answers.shift()!, join(root, 'home'))
      const pools = { 'api-credit': { concurrency: 0, budget: { shape: 'metered' as const, reader: { command: ['read-credit'] } } } }
      await writeConfig({ ...base, pools })
      const env = { HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state') }
      for (const change of [['--concurrency', '2'], ['--lane', 'night', '--cap', '2']]) {
        const result = await poolCapCommand(['--folder', folder, '--pool', 'api-credit', ...change], env)
        expect(result).toEqual({ code: 1, stdout: '', stderr: 'pool api-credit is a dollar meter with no slots; no cap gives it one\n' })
      }
      expect((await readConfig(folder)).pools).toEqual(pools)
      expect((await poolCapCommand(['--folder', folder], env)).stdout).toContain('night: api-credit 0 (pools.api-credit.concurrency)')
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
