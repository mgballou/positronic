import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { codexBudgetOf } from '../src/codex-budget.js'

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
