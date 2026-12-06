import type { Duration, Instant } from './primitives.js'

/** Billing instruments named in proposal 004. The kind is explicit metadata;
 * reset behavior is supplied separately because Decision 287 remains open. */
export type IntegrationBillingKind =
  | 'subscription'
  | 'prepaid'
  | 'credits'
  | 'metered'
  | 'local'

export type IntegrationLaneBudget = {
  readonly lane: string
  readonly amount: number
  readonly unit: string
  readonly period: {
    readonly startsAt: Instant
    readonly endsAt: Instant
  }
  readonly billingKind: IntegrationBillingKind
  /** Resolved reset boundaries, required from the caller rather than defaulted. */
  readonly resetRule: {
    readonly previousResetAt: Instant
    readonly nextResetAt: Instant
  }
  /**
   * How long a reading stands for the lane. Past it the forecast is `maybe`:
   * no new reading is not no new spend. Required, like the reset boundaries,
   * because a balance read hourly and an estimate reconciled daily age at
   * different rates.
   */
  readonly maxReadingAge: Duration
}

/** A cumulative usage reading since the active reset. */
export type LaneBudgetReading = {
  readonly at: Instant
  readonly amount: number
  readonly unit: string
  /**
   * `measured` is a balance read from the provider; `estimated` is spend
   * counted locally where no balance read exists (ADR 0015). Required, so an
   * unlabelled figure can never pass for a measurement.
   */
  readonly source: 'measured' | 'estimated'
}

export type BudgetProjection = {
  readonly answer: 'yes' | 'no' | 'maybe'
  readonly spentPct: number | null
  readonly projectedPct: number | null
  /** Percentage points remaining at the projected period end; can be negative. */
  readonly margin: number | null
  /** The active reset period the forecast runs over: the timeline's bounds. */
  readonly cycle: { readonly startsAt: Instant; readonly endsAt: Instant }
  /** The reading the forecast stands on; `null` when the period has none. */
  readonly reading: LaneBudgetReading | null
  readonly why: string
}

/**
 * Projection uncertainty is ±10 percentage points. A ten point band is a
 * deliberately visible guard around a simple straight-line forecast: daily
 * usage is lumpy, and a point estimate near the whole should not promise yes
 * or no. If that band crosses 100%, the answer is maybe.
 */
const PROJECTION_ERROR_POINTS = 10

function activeCycle(budget: IntegrationLaneBudget): { readonly startsAt: Instant; readonly endsAt: Instant } {
  if (
    !Number.isSafeInteger(budget.period.startsAt) ||
    !Number.isSafeInteger(budget.period.endsAt) ||
    budget.period.startsAt >= budget.period.endsAt ||
    !Number.isSafeInteger(budget.resetRule.previousResetAt) ||
    !Number.isSafeInteger(budget.resetRule.nextResetAt) ||
    budget.resetRule.previousResetAt >= budget.resetRule.nextResetAt
  ) {
    throw new RangeError('Budget period and reset period must have finite, ordered boundaries.')
  }
  const startsAt = Math.max(budget.period.startsAt, budget.resetRule.previousResetAt) as Instant
  const endsAt = Math.min(budget.period.endsAt, budget.resetRule.nextResetAt) as Instant
  if (startsAt >= endsAt) throw new RangeError('Budget reset period must overlap the configured period.')
  return { startsAt, endsAt }
}

/** Project current-cycle usage to the end of the explicitly supplied period. */
export function projectBudget(
  budget: IntegrationLaneBudget,
  readings: readonly LaneBudgetReading[],
  now: Instant,
): BudgetProjection {
  const cycle = activeCycle(budget)
  const currentStart = cycle.startsAt
  const currentEnd = cycle.endsAt
  const currentReading = readings
    .filter(
      (reading) =>
        reading.unit === budget.unit &&
        reading.at >= currentStart &&
        reading.at <= now &&
        reading.at <= currentEnd,
    )
    .reduce<LaneBudgetReading | null>(
      (latest, reading) => (latest === null || reading.at > latest.at ? reading : latest),
      null,
    )

  if (currentReading === null) {
    return {
      answer: 'maybe',
      spentPct: null,
      projectedPct: null,
      margin: null,
      cycle,
      reading: null,
      why: 'No usage reading exists for the active reset period.',
    }
  }

  // Pace runs to the moment the reading was taken: the time since then holds
  // spend nobody has measured, and counting it as zero would flatter the pace.
  const elapsed = currentReading.at - currentStart
  const cycleLength = currentEnd - currentStart
  if (budget.amount <= 0 || elapsed <= 0 || cycleLength <= 0 || now >= currentEnd) {
    return {
      answer: 'maybe',
      spentPct: null,
      projectedPct: null,
      margin: null,
      cycle,
      reading: currentReading,
      why: 'The active reset period has no usable positive amount of time to project.',
    }
  }

  const spentPct = (currentReading.amount / budget.amount) * 100
  const projectedPct = (spentPct * cycleLength) / elapsed
  const margin = 100 - projectedPct
  const age = now - currentReading.at
  if (age > budget.maxReadingAge) {
    return {
      answer: 'maybe',
      spentPct,
      projectedPct,
      margin,
      cycle,
      reading: currentReading,
      why: `The latest reading is ${span(age)} old, past this lane's ${span(budget.maxReadingAge)} limit; at its pace the period ends at ${projectedPct.toFixed(1)}%.`,
    }
  }
  const lower = projectedPct - PROJECTION_ERROR_POINTS
  const upper = projectedPct + PROJECTION_ERROR_POINTS
  const answer = upper < 100 ? 'yes' : lower > 100 ? 'no' : 'maybe'

  return {
    answer,
    spentPct,
    projectedPct,
    margin,
    cycle,
    reading: currentReading,
    why: `Projected ${projectedPct.toFixed(1)}% of the whole, with ±${PROJECTION_ERROR_POINTS} percentage points of forecast error.`,
  }
}

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A span in whole days, hours or minutes, rounded down. */
export const span = (ms: number): string => {
  const [count, unit] =
    ms >= DAY ? [Math.floor(ms / DAY), 'day'] : ms >= HOUR ? [Math.floor(ms / HOUR), 'hour'] : [Math.floor(ms / 60_000), 'minute']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}
