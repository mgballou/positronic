import { hours, instant } from '../../../src/primitives.js'
import type { IntegrationLaneBudget, LaneBalanceReading, LaneUsageRecord } from '../../../src/index.js'

export const PERIOD_START = instant(Date.UTC(2026, 8, 1))
export const MID_PERIOD = instant(Date.UTC(2026, 8, 16))
export const PERIOD_END = instant(Date.UTC(2026, 9, 1))

export const budget: IntegrationLaneBudget = {
  lane: 'day-job',
  amount: 100,
  unit: 'credits',
  period: { startsAt: PERIOD_START, endsAt: PERIOD_END },
  billingKind: 'subscription',
  resetRule: { previousResetAt: PERIOD_START, nextResetAt: PERIOD_END },
  maxReadingAge: hours(24),
}

export function usagePerDay(amount: number, days: number): LaneUsageRecord[] {
  return Array.from({ length: days }, (_, index) => ({
    lane: budget.lane,
    sourceEventId: `usage-${index}`,
    at: instant(PERIOD_START + index * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
    amount,
    unit: budget.unit,
  }))
}

export const reconciliationBalances: LaneBalanceReading[] = [
  { lane: budget.lane, sourceEventId: 'balance-open', at: PERIOD_START, amount: 100, unit: budget.unit },
  { lane: budget.lane, sourceEventId: 'balance-close', at: instant(PERIOD_START + 3 * 24 * 60 * 60 * 1000), amount: 85, unit: budget.unit },
]
