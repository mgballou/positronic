import type { BudgetProjection, IntegrationLaneBudget, LaneBudgetReading } from './lane-budget.js'
import { projectBudget } from './lane-budget.js'
import type { LaneBalanceReading, LaneUsageRecord } from './lane-reconcile.js'
import { effectiveLaneUsage } from './lane-reconcile.js'
import { instant } from './primitives.js'
import type { Instant } from './primitives.js'

const DAY_MS = 24 * 60 * 60 * 1000

export type LaneProjectionEvidence = {
  readonly at: Instant
  readonly source: 'measured' | 'estimated'
  readonly sourceEventIds: readonly string[]
}

export type LaneLedgerProjection = BudgetProjection & { readonly evidence: readonly LaneProjectionEvidence[] }

type ProjectedReadings = {
  readonly readings: LaneBudgetReading[]
  readonly evidence: LaneProjectionEvidence[]
}

type ProjectionState = ProjectedReadings & {
  cumulative: number
  priorBalance: LaneBalanceReading | undefined
  cumulativeAtBalance: number
}

/** Project the active lane budget from its durable usage and balance evidence. */
export function projectLaneLedger(
  budget: IntegrationLaneBudget,
  usage: readonly LaneUsageRecord[],
  balanceReadings: readonly LaneBalanceReading[],
  now: Instant,
): LaneLedgerProjection {
  const { start, end, endIsReset } = activePeriod(budget)
  const balances = balanceReadings.filter((reading) =>
    reading.lane === budget.lane && reading.unit === budget.unit && Number.isFinite(reading.amount) &&
    reading.amount >= 0 && reading.at >= start && reading.at <= now && (endIsReset ? reading.at < end : reading.at <= end),
  ).toSorted((left, right) => left.at - right.at)
  if (balances.some((reading) => reading.sourceEventId === undefined || reading.sourceEventId.trim().length === 0)) {
    throw new RangeError('Balance readings need source event ids for traceable projection evidence.')
  }
  const activeUsage = usage.filter((record) =>
    record.lane === budget.lane && record.unit === budget.unit && Number.isFinite(record.amount) &&
    record.amount >= 0 && record.at >= start && record.at <= now && record.at < end,
  )
  if (activeUsage.some((record) => record.sourceEventId === undefined || record.sourceEventId.trim().length === 0)) {
    throw new RangeError('Lane usage records need source event ids for traceable projection evidence.')
  }
  const effective = effectiveLaneUsage(activeUsage)
  const projected = projectReadings(budget, usage, effective, balances, now, start, end)
  return { ...projectBudget(budget, projected.readings, now), evidence: projected.evidence }
}

function activePeriod(budget: IntegrationLaneBudget): { start: Instant; end: Instant; endIsReset: boolean } {
  const { startsAt, endsAt } = budget.period
  const { previousResetAt, nextResetAt } = budget.resetRule
  const start = Math.max(startsAt, previousResetAt)
  const end = Math.min(endsAt, nextResetAt)
  if (
    !Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) || startsAt >= endsAt ||
    !Number.isSafeInteger(previousResetAt) || !Number.isSafeInteger(nextResetAt) ||
    previousResetAt >= nextResetAt || start >= end
  ) throw new RangeError('Budget period and reset period must have finite, ordered, overlapping boundaries.')
  return { start: instant(start), end: instant(end), endIsReset: nextResetAt <= endsAt }
}

function projectReadings(
  budget: IntegrationLaneBudget,
  rawUsage: readonly LaneUsageRecord[],
  usage: readonly LaneUsageRecord[],
  balances: readonly LaneBalanceReading[],
  now: Instant,
  start: Instant,
  end: Instant,
): ProjectedReadings {
  const horizon = instant(Math.max(start, Math.min(now, end)))
  const boundaries = new Set<number>([start, horizon])
  for (let boundary = start + DAY_MS; boundary < horizon; boundary += DAY_MS) boundaries.add(boundary)
  for (const reading of balances) if (reading.at > start && reading.at < horizon) boundaries.add(reading.at)
  const points = [...boundaries].sort((left, right) => left - right).map(instant)
  const state: ProjectionState = { cumulative: 0, priorBalance: undefined, cumulativeAtBalance: 0, readings: [], evidence: [] }
  const opening = balances.find((reading) => reading.at === start)
  if (opening !== undefined) setOpening(state, budget, opening)
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1]
    const to = points[index]
    if (from !== undefined && to !== undefined) projectInterval(state, budget, rawUsage, usage, balances, from, to)
  }
  return state
}

function setOpening(state: ProjectionState, budget: IntegrationLaneBudget, opening: LaneBalanceReading): void {
  state.cumulative = budget.amount - opening.amount
  state.readings.push({ at: opening.at, amount: state.cumulative, unit: budget.unit, source: 'measured' })
  state.evidence.push({ at: opening.at, source: 'measured', sourceEventIds: eventIds([opening.sourceEventId]) })
  state.priorBalance = opening
  state.cumulativeAtBalance = state.cumulative
}

function projectInterval(
  state: ProjectionState,
  budget: IntegrationLaneBudget,
  rawUsage: readonly LaneUsageRecord[],
  usage: readonly LaneUsageRecord[],
  balances: readonly LaneBalanceReading[],
  from: Instant,
  to: Instant,
): void {
  if (to <= from) return
  const closing = balances.find((reading) => reading.at === to)
  const intervalUsage = usage.filter((record) => record.at >= from && record.at < to)
  const ids = sourceIdsForInterval(rawUsage, intervalUsage)
  let source: 'measured' | 'estimated' | undefined
  if (closing !== undefined) source = applyBalance(state, budget, intervalUsage, closing, ids)
  else if (intervalUsage.length > 0) {
    state.cumulative += intervalUsage.reduce((sum, record) => sum + record.amount, 0)
    source = 'estimated'
  }
  if (source !== undefined) {
    state.readings.push({ at: to, amount: state.cumulative, unit: budget.unit, source })
    state.evidence.push({ at: to, source, sourceEventIds: [...new Set(ids)] })
  }
}

function applyBalance(
  state: ProjectionState,
  budget: IntegrationLaneBudget,
  usage: readonly LaneUsageRecord[],
  closing: LaneBalanceReading,
  ids: string[],
): 'measured' | 'estimated' {
  const opening = state.priorBalance
  const measured = opening === undefined || closing.amount <= opening.amount
  if (opening === undefined) state.cumulative = budget.amount - closing.amount
  else if (measured) {
    ids.unshift(...state.evidence
      .filter((evidence) => evidence.at > opening.at && evidence.at <= closing.at)
      .flatMap((evidence) => evidence.sourceEventIds))
    state.cumulative = state.cumulativeAtBalance + opening.amount - closing.amount
    discardAfter(state, opening.at)
  } else state.cumulative += usage.reduce((sum, record) => sum + record.amount, 0)
  ids.push(...eventIds([opening?.sourceEventId, closing.sourceEventId]))
  state.priorBalance = closing
  state.cumulativeAtBalance = state.cumulative
  return measured ? 'measured' : 'estimated'
}

function discardAfter(state: ProjectionState, at: Instant): void {
  for (let index = state.readings.length - 1; index >= 0; index -= 1) {
    if ((state.readings[index]?.at ?? at) > at) state.readings.splice(index, 1)
  }
  for (let index = state.evidence.length - 1; index >= 0; index -= 1) {
    if ((state.evidence[index]?.at ?? at) > at) state.evidence.splice(index, 1)
  }
}

function eventIds(values: readonly (string | undefined)[]): string[] {
  return values.filter((value): value is string => value !== undefined)
}

function sourceIdsForInterval(raw: readonly LaneUsageRecord[], effective: readonly LaneUsageRecord[]): string[] {
  const ids = new Set(effective.flatMap((record) => record.sourceEventId === undefined ? [] : [record.sourceEventId]))
  const originals = new Set(effective.flatMap((record) => record.sourceEventId === undefined ? [] : [laneEventKey(record.lane, record.sourceEventId)]))
  const corrections = raw.filter((record) =>
    record.correctionOf !== undefined && originals.has(laneEventKey(record.lane, record.correctionOf)),
  )
  return [...new Set([...ids, ...eventIds(corrections.map((record) => record.sourceEventId))])]
}

function laneEventKey(lane: string, sourceEventId: string): string {
  return JSON.stringify([lane, sourceEventId])
}
