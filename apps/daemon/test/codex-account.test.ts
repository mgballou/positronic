import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { accountReadingOf, codexAccountReader } from '../src/codex-account.js'
import { account } from './fixtures/limit-daemon.js'

const NOW = instant(Date.parse('2026-12-12T08:34:00-05:00'))
const RESET = '2026-12-12T09:01:25-05:00'

it('reads the spent window and the second it resets', () => {
  expect(accountReadingOf(account({ used: 100, resetsAt: RESET }), NOW)?.limit).toEqual({ spent: true, resetsAt: Date.parse(RESET) })
  expect(accountReadingOf(account({ used: 12, resetsAt: RESET }), NOW)?.limit).toEqual({ spent: false, resetsAt: null })
})

it('waits for the later window when both are spent', () => {
  const limit = accountReadingOf(account({ used: 100, resetsAt: RESET }, 100), NOW)?.limit
  expect(limit?.resetsAt).toBe(Date.parse('2026-12-17T09:00:00-05:00'))
})

it('measures nothing from an answer it cannot read', () => {
  for (const answer of [null, {}, { rateLimits: {} }, { rateLimits: { primary: { usedPercent: 'full' } } }]) {
    expect(accountReadingOf(answer, NOW)).toBeNull()
  }
})

it('asks once per interval, a failure included, and stops calling a window spent once it has reset', async () => {
  let now = Number(NOW)
  let asks = 0
  let answer: () => Promise<unknown> = async () => { throw new Error('codex is not installed') }
  const read = codexAccountReader({ now: () => now, ask: () => { asks += 1; return answer() } })
  expect([await read(300_000), await read(300_000), asks]).toEqual([null, null, 1])

  answer = async () => account({ used: 100, resetsAt: RESET })
  now += 300_000
  expect((await read(300_000))?.limit.spent).toBe(true)
  now = Date.parse(RESET) + 1
  expect((await read(3_600_000))?.limit.spent).toBe(false)
  expect(asks).toBe(2)
})
