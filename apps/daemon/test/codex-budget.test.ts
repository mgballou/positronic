import { expect, it } from 'vitest'

import { EMPTY_RUN_STATE, costPerPoint, eventId, instant, mins, percent, reduce, zone } from '../../../packages/deciding/src/index.js'
import type { Event, RunState } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { accountReadingOf } from '../src/codex-account.js'
import { codexBudgetOf, codexBudgetReader, recordCodexPools } from '../src/codex-budget.js'

it('uses the tighter Codex window and preserves the provider reset time', () => {
  const reading = codexBudgetOf({
    windows: [
      { window_minutes: 300, used_percent: 12 },
      { window_minutes: 10_080, used_percent: 83, resets_at: 1_794_200_000 },
    ],
  })

  expect(reading).toEqual({ percent: 83, baseWindow: 'week', week: 83, weekResetsAt: instant(1_794_200_000_000) })
})

it('keeps a completed reset readable and names only reported durations', () => {
  expect(codexBudgetOf({ windows: [{ window_minutes: 300, used_percent: 100, reset: true }] }))
    .toEqual({ percent: 0, baseWindow: null })
  expect(codexBudgetOf({ windows: [{ window_minutes: 60, used_percent: 32 }] }))
    .toEqual({ percent: 32, baseWindow: null })
})

it('cannot restore a retired window from a fallback session after an account read', async () => {
  const account = {
    readAt: instant(10_000), planType: 'prolite',
    windows: [{ minutes: 10_080, percent: 0, resetsAt: null }],
    resetCredits: null,
  }
  const week = { window_minutes: 10_080, used_percent: 10 }
  let print = {
    readAt: instant(10_001),
    windows: [week, { window_minutes: 300, used_percent: 100 }],
  }
  const read = codexBudgetReader(async () => print, () => instant(10_002), () => account)
  expect(await read()).toBeNull()
  print = { ...print, windows: [week] }
  expect(await read()).toMatchObject({ percent: 10, baseWindow: 'week' })
})

it.each([false, true])('replaces only default account pool limits on plan change (intervening null: %s)', async (missingPlan) => {
  const budget = { shape: 'window' as const, ceilingPct: 95 }
  const seed = EMPTY_RUN_STATE({
    zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(95), deadline: null, concurrency: 1,
    idleSpan: mins(20), refill: false, recapWait: mins(10),
    taskAgents: { default: { kind: 'codex', pool: 'codex' }, byClass: { other: { kind: 'codex', pool: 'other' } } },
    pools: { codex: { concurrency: 1, budget }, other: { concurrency: 1, budget: { ...budget, reader: { command: ['usage'] } } } },
  })
  const account = (planType: string | null, at: number) =>
    accountReadingOf({ rateLimits: { planType, primary: { usedPercent: 10, windowDurationMins: 300 } } }, instant(at))!
  let state: RunState = reduce(seed, {
    kind: 'codex.account_read', at: instant(1_000), id: eventId('000000000001'),
    account: account('pro', 1_000).account,
  })
  type AccountRead = Extract<Event, { kind: 'codex.account_read' }>
  const appended: Omit<AccountRead, 'id'>[] = []
  const poll = async (plan: string | null, at: number) => recordCodexPools({
    log: { append: async (event: Omit<AccountRead, 'id'>) => {
      appended.push(event)
      state = reduce(state, { ...event, id: eventId(String(appended.length + 1).padStart(12, '0')) })
    } } as unknown as EventLog,
    state, now: instant(at), maxAge: 0,
    terms: { anchor: instant(0), plan: seed.weekPlan, ceiling: percent(95), override: false },
    readAccount: async () => account(plan, at),
    readPool: async () => ({ kind: 'unavailable' }),
  })

  if (missingPlan) {
    await poll(null, 2_000)
    expect(state.codexAccount?.planType).toBeNull()
    expect(appended[0]).not.toHaveProperty('replaceLimits')
  }
  await poll('plus', 3_000)
  expect(appended.at(-1)).toMatchObject({ kind: 'codex.account_read', previousPlanType: 'pro', replaceLimits: { pools: ['codex'] } })
})
