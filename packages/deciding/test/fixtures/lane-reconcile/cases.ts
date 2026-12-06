import { hours, instant } from '../../../src/primitives.js'
import type { IntegrationLaneBudget } from '../../../src/lane-budget.js'

export const DAY_START = instant(Date.UTC(2026, 9, 14))
export const NEXT_DAY = instant(Date.UTC(2026, 9, 15))
export const AFTER_NEXT_DAY = instant(Date.UTC(2026, 9, 16))

export const budget: IntegrationLaneBudget = {
  lane: 'work-api',
  amount: 100,
  unit: 'dollars',
  period: {
    startsAt: instant(Date.UTC(2026, 9, 1)),
    endsAt: instant(Date.UTC(2026, 10, 1)),
  },
  billingKind: 'prepaid',
  resetRule: {
    previousResetAt: instant(Date.UTC(2026, 9, 1)),
    nextResetAt: instant(Date.UTC(2026, 10, 1)),
  },
  maxReadingAge: hours(24),
}
