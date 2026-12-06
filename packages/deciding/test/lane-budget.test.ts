import { describe, expect, it } from 'vitest'

import { instant } from '../src/primitives.js'
import { projectBudget } from '../src/lane-budget.js'
import { reconcileDailySpend, reconcileLaneCostReport, resolveLaneSpend } from '../src/lane-reconcile.js'
import { budgets, MID_PERIOD, PERIOD_END } from './fixtures/lane-budget/cases.js'

const reading = (at: ReturnType<typeof instant>, amount: number) => ({
  at,
  amount,
  unit: 'unit',
  source: 'measured' as const,
})

describe('projectBudget', () => {
  it('says yes when spend is on pace to last the period', () => {
    const result = projectBudget(budgets[0]!, [reading(MID_PERIOD, 40)], MID_PERIOD)
    expect(result.answer).toBe('yes')
    expect(result.projectedPct).toBeCloseTo(80, 0)
    expect(result.margin).toBeCloseTo(20, 0)
  })

  it('says yes when spend is ahead of pace', () => {
    expect(projectBudget(budgets[0]!, [reading(MID_PERIOD, 20)], MID_PERIOD).answer).toBe('yes')
  })

  it('says no when spend is behind pace', () => {
    expect(projectBudget(budgets[0]!, [reading(MID_PERIOD, 80)], MID_PERIOD).answer).toBe('no')
  })

  it('says maybe with a reason when no reading exists', () => {
    const result = projectBudget(budgets[0]!, [], MID_PERIOD)
    expect(result.answer).toBe('maybe')
    expect(result.why.toLowerCase()).toContain('no usage reading')
  })

  it('starts the forecast at a reset inside the period', () => {
    const resetAt = instant(Date.UTC(2026, 8, 10))
    const budget = {
      ...budgets[0]!,
      resetRule: { previousResetAt: resetAt, nextResetAt: PERIOD_END },
    }
    const result = projectBudget(
      budget,
      [reading(instant(Date.UTC(2026, 8, 5)), 90), reading(MID_PERIOD, 10)],
      MID_PERIOD,
    )
    expect(result.spentPct).toBe(10)
    expect(result.projectedPct).toBeCloseTo(35, 0)
    expect(result.answer).toBe('yes')
  })
})

describe('budget reset validation', () => {
  it('rejects reversed or empty reset periods instead of projecting their intersection', () => {
    const budget = budgets[0]!
    expect(() => projectBudget({ ...budget, resetRule: { previousResetAt: MID_PERIOD, nextResetAt: MID_PERIOD } }, [], MID_PERIOD)).toThrow('reset period')
    expect(() => projectBudget({ ...budget, resetRule: { previousResetAt: PERIOD_END, nextResetAt: MID_PERIOD } }, [], MID_PERIOD)).toThrow('reset period')
  })
})

describe('reset-safe spend reconciliation', () => {
  it('uses an estimate or unavailable result when balance readings cross the reset boundary', () => {
    const budget = {
      ...budgets[0]!,
      resetRule: { previousResetAt: budgets[0]!.period.startsAt, nextResetAt: instant(budgets[0]!.period.startsAt + 12 * 3_600_000) },
    }
    const from = budget.period.startsAt
    const to = instant(from + 24 * 3_600_000)
    const balances = [
      { lane: budget.lane, sourceEventId: 'balance-reset-open', at: from, amount: 80, unit: budget.unit },
      { lane: budget.lane, sourceEventId: 'balance-reset-close', at: to, amount: 70, unit: budget.unit },
    ]
    const estimate = resolveLaneSpend(budget, from, balances, [
      { lane: budget.lane, sourceEventId: 'usage-1', at: instant(from + 1), amount: 110, unit: budget.unit },
      { lane: budget.lane, sourceEventId: 'usage-2', at: instant(from + 13 * 3_600_000), amount: 500, unit: budget.unit },
    ])
    expect(estimate).toMatchObject({ spend: 110, source: 'estimate' })
    expect(resolveLaneSpend(budget, from, balances, [])).toMatchObject({ spend: null, source: 'unavailable' })
    expect(() => reconcileDailySpend(
      budget,
      from,
      to,
      [],
      balances[0]!,
      balances[1]!,
      0,
    )).toThrow('reset')
  })

  it('reconciles balance-only evidence when no usage events exist', () => {
    const budget = budgets[0]!
    const from = budget.period.startsAt
    const to = instant(from + 24 * 3_600_000)
    const result = reconcileDailySpend(
      budget,
      from,
      to,
      [],
      { lane: budget.lane, sourceEventId: 'balance-only-open', at: from, amount: 100, unit: budget.unit },
      { lane: budget.lane, sourceEventId: 'balance-only-close', at: to, amount: 90, unit: budget.unit },
      0,
    )

    expect(result).toMatchObject({ estimatedSpend: 0, balanceSpend: 10, correctedReading: { amount: 10 } })
  })
})

describe('authoritative cost reports', () => {
  it('reconciles an authoritative same-lane, unit, and interval cost report without balances', () => {
    const budget = budgets[0]!
    const from = budget.period.startsAt
    const to = instant(from + 24 * 3_600_000)
    const result = reconcileLaneCostReport(
      budget,
      from,
      to,
      [
        { lane: budget.lane, sourceEventId: 'usage-1', at: instant(from + 1), amount: 10, unit: budget.unit },
        { lane: 'other-lane', sourceEventId: 'usage-2', at: instant(from + 2), amount: 100, unit: budget.unit },
        { lane: budget.lane, sourceEventId: 'usage-3', at: instant(from + 3), amount: 100, unit: 'other-unit' },
        { lane: budget.lane, sourceEventId: 'usage-4', at: to, amount: 100, unit: budget.unit },
      ],
      { lane: budget.lane, from, to, amount: 12, unit: budget.unit },
      5,
    )

    expect(result).toMatchObject({
      estimatedSpend: 10,
      reportedSpend: 12,
      drift: 2,
      correctedReading: { at: to, amount: 17, unit: budget.unit },
    })
    expect(() => reconcileLaneCostReport(
      budget,
      from,
      to,
      [],
      { lane: 'other-lane', from, to, amount: 12, unit: budget.unit },
      0,
    )).toThrow('Cost report')
    expect(() => reconcileLaneCostReport(
      budget,
      from,
      to,
      [],
      { lane: budget.lane, from, to, amount: 12, unit: 'other-unit' },
      0,
    )).toThrow('Cost report')
    expect(() => reconcileLaneCostReport(
      budget,
      from,
      to,
      [],
      { lane: budget.lane, from: instant(from + 1), to, amount: 12, unit: budget.unit },
      0,
    )).toThrow('Cost report')
  })
})

describe('projectBudget', () => {
  it.each(budgets.map((budget) => [budget.billingKind, budget] as const))(
    'projects a %s billing kind using its required amount, unit, period, and reset rule',
    (_kind, budget) => {
      const result = projectBudget(budget, [reading(MID_PERIOD, 40)], MID_PERIOD)
      expect(result.answer).toBe('yes')
      expect(result.spentPct).toBe(40)
    },
  )

  it('paces spend against the time the reading was taken, not the time it is read', () => {
    const takenAt = instant(Date.UTC(2026, 8, 11))
    const result = projectBudget(budgets[0]!, [reading(takenAt, 20)], instant(takenAt + 12 * 3_600_000))
    expect(result.projectedPct).toBeCloseTo(60, 6)
  })

  it('degrades a reading past the lane freshness limit to maybe instead of counting silence as zero spend', () => {
    const dayOne = instant(Date.UTC(2026, 8, 2))
    const onDayOne = projectBudget(budgets[0]!, [reading(dayOne, 20)], dayOne)
    expect(onDayOne.answer).toBe('no')
    const fortnightLater = projectBudget(budgets[0]!, [reading(dayOne, 20)], MID_PERIOD)
    expect(fortnightLater.answer).toBe('maybe')
    expect(fortnightLater.projectedPct).toBeCloseTo(600, 6)
    expect(fortnightLater.why).toContain('14 days old')
    expect(fortnightLater.reading?.at).toBe(dayOne)
  })

  it('returns a positive margin when the forecast is below the whole', () => {
    const result = projectBudget(budgets[0]!, [reading(MID_PERIOD, 20)], MID_PERIOD)
    expect(result.margin).toBeGreaterThan(0)
  })
})
