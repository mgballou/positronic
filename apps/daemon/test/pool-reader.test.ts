import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { poolWindowReader } from '../src/pool-reader.js'

it('reads and caches a provider window per pool and command', async () => {
  let at = instant(1_000)
  let calls = 0
  const read = poolWindowReader(async () => {
    calls += 1
    return JSON.stringify({ fiveHourPct: 22, weekPct: 31, resetsAt: '2026-11-09T09:00:00Z' })
  }, () => at)
  const reader = { command: ['provider', 'usage'] }

  const first = await read('gateway', reader)
  at = instant(2_000)
  const cached = await read('gateway', reader)

  expect(first).toEqual({ fiveHour: 22, week: 31, weekResetsAt: instant(Date.parse('2026-11-09T09:00:00Z')) })
  expect(cached).toEqual(first)
  expect(calls).toBe(1)
})

it('treats a failed or malformed provider response as unavailable', async () => {
  const read = poolWindowReader(async () => '{not json', () => instant(1_000))

  await expect(read('gateway', { command: ['provider', 'usage'] })).resolves.toBeNull()
})
