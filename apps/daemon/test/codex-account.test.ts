import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { accountReadingOf, codexAccountReader } from '../src/codex-account.js'
import { resetExpiryNotice } from '../src/codex-budget.js'
import prolite from './fixtures/codex-prolite-2026-12-22.json' with { type: 'json' }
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

it('reads the actual weekly-only prolite response including the banked reset', () => {
  const snapshot = accountReadingOf(prolite.result, instant(prolite.readAt))?.account
  const expiresAt = 1_798_267_362_000
  expect(snapshot).toEqual({
    readAt: prolite.readAt,
    planType: 'prolite',
    windows: [{ minutes: 10_080, percent: 0, resetsAt: 1_798_584_573_000 }],
    resetCredits: { availableCount: 1, expiresAt },
  })
  expect(resetExpiryNotice(snapshot, instant(expiresAt - 48 * 60 * 60_000 - 1))).toBeNull()
  expect(resetExpiryNotice(snapshot, instant(expiresAt - 48 * 60 * 60_000))?.body).toContain(new Date(expiresAt).toISOString())
  expect(resetExpiryNotice(snapshot, instant(expiresAt))).toBeNull()
})

it('takes the soonest expiry from available credits and ignores used and expired ones', () => {
  const { rateLimitResetCredits } = prolite.result
  const credit = rateLimitResetCredits.credits[0]!
  const expiring = Math.floor(prolite.readAt / 1000) + 100
  const snapshot = accountReadingOf({
    ...prolite.result,
    rateLimitResetCredits: { availableCount: 2, credits: [
      { ...credit, expiresAt: expiring - 1, status: 'redeemed' },
      { ...credit, expiresAt: expiring - 101 },
      credit,
      { ...credit, expiresAt: expiring },
    ] },
  }, instant(prolite.readAt))?.account
  expect(snapshot?.resetCredits).toEqual({ availableCount: 2, expiresAt: expiring * 1000 })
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
