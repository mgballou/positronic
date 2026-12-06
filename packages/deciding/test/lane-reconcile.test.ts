import { describe, expect, it } from 'vitest'

import { reconcileDailySpend, resolveLaneSpend } from '../src/lane-reconcile.js'
import { instant } from '../src/primitives.js'
import { AFTER_NEXT_DAY, budget, DAY_START, NEXT_DAY } from './fixtures/lane-reconcile/cases.js'

describe('resolveLaneSpend', () => {
  it('uses the balance change for a day and labels it balance', () => {
    const result = resolveLaneSpend(
      budget,
      DAY_START,
      [
        { lane: budget.lane, at: DAY_START, amount: 80, unit: budget.unit },
        { lane: budget.lane, at: NEXT_DAY, amount: 67, unit: budget.unit },
      ],
      [],
    )

    expect(result).toEqual({
      lane: budget.lane,
      day: DAY_START,
      spend: 13,
      unit: budget.unit,
      source: 'balance',
    })
  })

  it('returns a labelled estimate from recorded usage when balance readings are absent', () => {
    const result = resolveLaneSpend(
      budget,
      DAY_START,
      [],
      [
        { lane: budget.lane, at: instant(DAY_START + 60_000), amount: 4, unit: budget.unit },
        { lane: budget.lane, at: instant(DAY_START + 120_000), amount: 6, unit: budget.unit },
      ],
    )

    expect(result).toEqual({
      lane: budget.lane,
      day: DAY_START,
      spend: 10,
      unit: budget.unit,
      source: 'estimate',
    })
  })

  it('returns no spend and a reason when neither balance nor usage exists', () => {
    const result = resolveLaneSpend(budget, DAY_START, [], [])

    expect(result).toEqual({
      lane: budget.lane,
      day: DAY_START,
      spend: null,
      unit: budget.unit,
      source: 'unavailable',
      reason: 'No compatible balance readings or recorded usage exist for this day.',
    })
  })
})

describe('reconcileDailySpend', () => {
  it('records two estimated days, their balance drift, and corrected cumulative spend', () => {
    const result = reconcileDailySpend(
      budget,
      DAY_START,
      AFTER_NEXT_DAY,
      [
        { lane: budget.lane, at: instant(DAY_START + 60_000), amount: 10, unit: budget.unit },
        { lane: budget.lane, at: instant(NEXT_DAY + 60_000), amount: 12, unit: budget.unit },
      ],
      { lane: budget.lane, at: DAY_START, amount: 80, unit: budget.unit },
      { lane: budget.lane, at: AFTER_NEXT_DAY, amount: 53, unit: budget.unit },
      20,
    )

    expect(result).toEqual({
      lane: budget.lane,
      from: DAY_START,
      to: AFTER_NEXT_DAY,
      estimatedSpend: 22,
      balanceReadings: {
        opening: { lane: budget.lane, at: DAY_START, amount: 80, unit: budget.unit },
        closing: { lane: budget.lane, at: AFTER_NEXT_DAY, amount: 53, unit: budget.unit },
      },
      balanceSpend: 27,
      drift: 5,
      correctedReading: { at: AFTER_NEXT_DAY, amount: 47, unit: budget.unit },
    })
  })
})
