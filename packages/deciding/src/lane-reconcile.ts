import { instant } from './primitives.js'
import type { Instant } from './primitives.js'
import type { IntegrationLaneBudget } from './lane-budget.js'

export type LaneBalanceReading = {
  readonly lane: string
  readonly sourceEventId?: string
  readonly at: Instant
  /** Remaining balance in the lane's configured unit. */
  readonly amount: number
  readonly unit: string
}

export type LaneUsageRecord = {
  /** Stable id supplied by the source system; retries reuse the same id. */
  readonly sourceEventId?: string
  /** A replacement for this earlier usage event, appended as a new event. */
  readonly correctionOf?: string
  /** A recorded lane cost, not a provider window's cumulative `used` value. */
  readonly lane: string
  readonly at: Instant
  readonly amount: number
  readonly unit: string
}

/** Resolve append-only corrections as replacement amounts while retaining their event ids. */
export function effectiveLaneUsage(records: readonly LaneUsageRecord[]): LaneUsageRecord[] {
  const originals = new Map<string, LaneUsageRecord>()
  const corrections = new Map<string, LaneUsageRecord[]>()
  const anonymous: LaneUsageRecord[] = []
  for (const record of records) {
    if (record.sourceEventId === undefined) anonymous.push(record)
    else if (record.correctionOf === undefined) originals.set(eventKey(record.lane, record.sourceEventId), record)
    else {
      const key = eventKey(record.lane, record.correctionOf)
      corrections.set(key, [...(corrections.get(key) ?? []), record])
    }
  }
  return [...anonymous, ...originals.values()].map((original) => {
    const sourceEventId = original.sourceEventId
    if (sourceEventId === undefined) return original
    const latest = corrections.get(eventKey(original.lane, sourceEventId))?.at(-1)
    return latest === undefined ? original : { ...original, amount: latest.amount, correctionOf: sourceEventId }
  })
}

function eventKey(lane: string, sourceEventId: string): string {
  return JSON.stringify([lane, sourceEventId])
}

/** An authoritative aggregate cost report for one lane, unit, and half-open interval. */
export type LaneCostReport = {
  readonly lane: string
  readonly from: Instant
  readonly to: Instant
  readonly amount: number
  readonly unit: string
}

export type LaneSpend = {
  readonly lane: string
  readonly day: Instant
  readonly spend: number
  readonly unit: string
  readonly source: 'balance' | 'estimate'
}

export type MissingLaneSpend = {
  readonly lane: string
  readonly day: Instant
  readonly spend: null
  readonly unit: string
  readonly source: 'unavailable'
  readonly reason: string
}

export type LaneSpendResult = LaneSpend | MissingLaneSpend

export type DailyReconciliation = {
  readonly lane: string
  readonly from: Instant
  readonly to: Instant
  readonly estimatedSpend: number
  readonly balanceReadings: {
    readonly opening: LaneBalanceReading
    readonly closing: LaneBalanceReading
  }
  readonly balanceSpend: number
  readonly drift: number
  readonly correctedReading: {
    readonly at: Instant
    readonly amount: number
    readonly unit: string
  }
}

export type CostReportReconciliation = {
  readonly lane: string
  readonly from: Instant
  readonly to: Instant
  readonly estimatedSpend: number
  readonly reportedSpend: number
  readonly drift: number
  readonly correctedReading: {
    readonly at: Instant
    readonly amount: number
    readonly unit: string
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Prefer an exact daily balance delta; otherwise sum recorded costs as an estimate. */
export function resolveLaneSpend(
  budget: IntegrationLaneBudget,
  day: Instant,
  balanceReadings: readonly LaneBalanceReading[],
  usage: readonly LaneUsageRecord[],
  to: Instant = instant(day + DAY_MS),
): LaneSpendResult {
  const nextDay = to
  const withinReset = isResetScopedInterval(budget, day, nextDay, false)
  const previousBalance = balanceReadings.find(
    (reading) => withinReset && isCompatible(reading, budget) && reading.at === day,
  )
  const nextBalance = balanceReadings.find(
    (reading) => withinReset && isCompatible(reading, budget) && reading.at === nextDay,
  )

  if (previousBalance !== undefined && nextBalance !== undefined && nextBalance.amount <= previousBalance.amount) {
    return {
      lane: budget.lane,
      day,
      spend: previousBalance.amount - nextBalance.amount,
      unit: budget.unit,
      source: 'balance',
    }
  }

  const validWindow =
    Number.isSafeInteger(budget.period.startsAt) &&
    Number.isSafeInteger(budget.period.endsAt) &&
    budget.period.startsAt < budget.period.endsAt &&
    Number.isSafeInteger(budget.resetRule.previousResetAt) &&
    Number.isSafeInteger(budget.resetRule.nextResetAt) &&
    budget.resetRule.previousResetAt < budget.resetRule.nextResetAt
  const estimateFrom = Math.max(day, budget.period.startsAt, budget.resetRule.previousResetAt)
  const estimateTo = Math.min(nextDay, budget.period.endsAt, budget.resetRule.nextResetAt)
  const dailyUsage = effectiveLaneUsage(usage)
    .filter(
      (record) =>
        validWindow &&
        estimateFrom < estimateTo &&
        record.lane === budget.lane &&
        record.unit === budget.unit &&
        record.at >= estimateFrom &&
        record.at < estimateTo &&
        Number.isFinite(record.amount) &&
        record.amount >= 0,
    )

  if (dailyUsage.length > 0) {
    const estimated = dailyUsage.reduce((total, record) => total + record.amount, 0)
    return { lane: budget.lane, day, spend: estimated, unit: budget.unit, source: 'estimate' }
  }

  return {
    lane: budget.lane,
    day,
    spend: null,
    unit: budget.unit,
    source: 'unavailable',
    reason: 'No compatible balance readings or recorded usage exist for this day.',
  }
}

function isResetScopedInterval(
  budget: IntegrationLaneBudget,
  from: Instant,
  to: Instant,
  allowResetEnd: boolean,
): boolean {
  return (
    Number.isSafeInteger(budget.period.startsAt) &&
    Number.isSafeInteger(budget.period.endsAt) &&
    budget.period.startsAt < budget.period.endsAt &&
    Number.isSafeInteger(budget.resetRule.previousResetAt) &&
    Number.isSafeInteger(budget.resetRule.nextResetAt) &&
    budget.resetRule.previousResetAt < budget.resetRule.nextResetAt &&
    from >= budget.period.startsAt &&
    to <= budget.period.endsAt &&
    from >= budget.resetRule.previousResetAt &&
    (allowResetEnd ? to <= budget.resetRule.nextResetAt : to < budget.resetRule.nextResetAt)
  )
}

/** Reconcile local estimates to an authoritative report without inventing balance readings. */
export function reconcileLaneCostReport(
  budget: IntegrationLaneBudget,
  from: Instant,
  to: Instant,
  usage: readonly LaneUsageRecord[],
  report: LaneCostReport,
  previousCumulativeSpend: number,
): CostReportReconciliation {
  if (
    to <= from ||
    !isResetScopedInterval(budget, from, to, true) ||
    report.lane !== budget.lane ||
    report.unit !== budget.unit ||
    report.from !== from ||
    report.to !== to ||
    !Number.isFinite(report.amount) ||
    report.amount < 0 ||
    !Number.isFinite(previousCumulativeSpend) ||
    previousCumulativeSpend < 0
  ) {
    throw new RangeError('Cost report must match the lane, unit, ordered interval, reset period, and valid prior spend.')
  }

  const estimatedSpend = effectiveLaneUsage(usage)
    .filter(
      (record) =>
        record.lane === budget.lane &&
        record.unit === budget.unit &&
        record.at >= from &&
        record.at < to &&
        Number.isFinite(record.amount) &&
        record.amount >= 0,
    )
    .reduce((total, record) => total + record.amount, 0)

  return {
    lane: budget.lane,
    from,
    to,
    estimatedSpend,
    reportedSpend: report.amount,
    drift: report.amount - estimatedSpend,
    correctedReading: {
      at: to,
      amount: previousCumulativeSpend + report.amount,
      unit: budget.unit,
    },
  }
}

function isCompatible(reading: LaneBalanceReading, budget: IntegrationLaneBudget): boolean {
  return (
    reading.lane === budget.lane &&
    reading.unit === budget.unit &&
    Number.isFinite(reading.amount) &&
    reading.amount >= 0
  )
}

export function reconcileDailySpend(
  budget: IntegrationLaneBudget,
  from: Instant,
  to: Instant,
  usage: readonly LaneUsageRecord[],
  openingBalance: LaneBalanceReading,
  closingBalance: LaneBalanceReading,
  previousCumulativeSpend: number,
): DailyReconciliation {
  if (
    to <= from ||
    !isCompatible(openingBalance, budget) ||
    !isCompatible(closingBalance, budget) ||
    !isResetScopedInterval(budget, from, to, false) ||
    openingBalance.at !== from ||
    closingBalance.at !== to ||
    closingBalance.amount > openingBalance.amount ||
    !Number.isFinite(previousCumulativeSpend) ||
    previousCumulativeSpend < 0
  ) {
    throw new RangeError('Daily reconciliation requires compatible balance readings within one ordered reset period and a valid prior spend.')
  }

  const estimatedSpend = effectiveLaneUsage(usage)
    .filter(
      (record) =>
        record.lane === budget.lane &&
        record.unit === budget.unit &&
        record.at >= from &&
        record.at < to &&
        Number.isFinite(record.amount) &&
        record.amount >= 0,
    )
    .reduce((total, record) => total + record.amount, 0)
  const balanceSpend = openingBalance.amount - closingBalance.amount

  return {
    lane: budget.lane,
    from,
    to,
    estimatedSpend,
    balanceReadings: { opening: openingBalance, closing: closingBalance },
    balanceSpend,
    drift: balanceSpend - estimatedSpend,
    correctedReading: {
      at: closingBalance.at,
      amount: previousCumulativeSpend + balanceSpend,
      unit: budget.unit,
    },
  }
}
