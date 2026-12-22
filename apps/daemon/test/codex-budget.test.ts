import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { codexBudgetOf, codexBudgetReader } from '../src/codex-budget.js'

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
