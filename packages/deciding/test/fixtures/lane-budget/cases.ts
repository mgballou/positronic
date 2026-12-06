import { hours, instant } from '../../../src/primitives.js'
import type { IntegrationLaneBudget } from '../../../src/lane-budget.js'

const start = instant(Date.UTC(2026, 8, 1))
const end = instant(Date.UTC(2026, 9, 1))

const billingKinds = [
  'subscription',
  'prepaid',
  'credits',
  'metered',
  'local',
] as const

export const budgets: readonly IntegrationLaneBudget[] = billingKinds.map((billingKind) => ({
  lane: 'lane-one',
  amount: 100,
  unit: 'unit',
  period: { startsAt: start, endsAt: end },
  billingKind,
  resetRule: {
    previousResetAt: start,
    nextResetAt: end,
  },
  maxReadingAge: hours(24),
}))

export const PERIOD_START = start
export const PERIOD_END = end
export const MID_PERIOD = instant(Date.UTC(2026, 8, 16))
