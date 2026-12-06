import { describe, expect, it } from 'vitest'

import { projectLaneLedger } from '../src/lane-ledger-projection.js'
import { instant } from '../src/primitives.js'
import { budget, MID_PERIOD, PERIOD_START, reconciliationBalances, usagePerDay } from './fixtures/lane-ledger-projection/cases.js'

describe('projectLaneLedger', () => {
  it.each([
    ['yes', 1],
    ['maybe', 50 / 15],
    ['no', 5],
  ] as const)('projects a month of stored estimates as %s', (answer, dailySpend) => {
    const result = projectLaneLedger(budget, usagePerDay(dailySpend, 15), [], MID_PERIOD)

    expect(result.answer).toBe(answer)
    expect(result.projectedPct).not.toBeNull()
  })

  it('uses a bracketing balance pair to correct estimated days before projection', () => {
    const now = instant(PERIOD_START + 3 * 24 * 60 * 60 * 1000)
    const result = projectLaneLedger(
      budget,
      usagePerDay(1, 3),
      reconciliationBalances,
      now,
    )

    expect(result.answer).toBe('no')
    expect(result.projectedPct).toBe(150)
    expect(result.evidence.at(-1)).toEqual({
      at: now,
      source: 'measured',
      sourceEventIds: ['usage-0', 'usage-1', 'usage-2', 'balance-open', 'balance-close'],
    })
  })

  it('splits at an intraday balance and keeps post-reading estimates in labelled evidence', () => {
    const { result, now, noon } = intradayBalanceProjection()

    expect(result.reading).toMatchObject({ at: now, amount: 14, source: 'estimated' })
    expect(result.evidence).toEqual([
      { at: PERIOD_START, source: 'measured', sourceEventIds: ['balance-open'] },
      { at: noon, source: 'measured', sourceEventIds: ['balance-open', 'balance-noon'] },
      { at: now, source: 'estimated', sourceEventIds: ['after-close-1'] },
    ])
  })

  it('applies a linked correction once and retains both event ids as evidence', () => {
    const at = instant(PERIOD_START + 4 * 60 * 60 * 1000)
    const now = instant(PERIOD_START + 24 * 60 * 60 * 1000)
    const result = projectLaneLedger(
      budget,
      [
        { lane: budget.lane, sourceEventId: 'usage-original', at, amount: 8, unit: budget.unit },
        { lane: budget.lane, sourceEventId: 'usage-correction', correctionOf: 'usage-original', at, amount: 3, unit: budget.unit },
      ],
      [],
      now,
    )

    expect(result.reading).toMatchObject({ at: now, amount: 3, source: 'estimated' })
    expect(result.evidence.at(-1)).toEqual({ at: now, source: 'estimated', sourceEventIds: ['usage-original', 'usage-correction'] })
  })

  it('answers maybe with a reason when no records or balances exist', () => {
    const result = projectLaneLedger(budget, [], [], MID_PERIOD)

    expect(result.answer).toBe('maybe')
    expect(result.why.toLowerCase()).toContain('no usage reading')
  })

  it('rejects an invalid active reset period before reading balances', () => {
    const invalid = {
      ...budget,
      resetRule: { previousResetAt: budget.period.endsAt, nextResetAt: PERIOD_START },
    }
    expect(() => projectLaneLedger(invalid, [], [], MID_PERIOD)).toThrow('reset period')
  })

  it('ignores incompatible balance readings when the billing period ends before the reset', () => {
    const shortPeriod = {
      ...budget,
      period: { startsAt: PERIOD_START, endsAt: instant(PERIOD_START + 10 * 24 * 60 * 60 * 1000) },
      resetRule: { previousResetAt: PERIOD_START, nextResetAt: instant(PERIOD_START + 20 * 24 * 60 * 60 * 1000) },
    }
    const result = projectLaneLedger(
      shortPeriod,
      [],
      [
        { lane: 'another-lane', at: PERIOD_START, amount: 100, unit: budget.unit },
        { lane: budget.lane, at: instant(MID_PERIOD + 1), amount: 100, unit: budget.unit },
      ],
      MID_PERIOD,
    )
    expect(result.reading).toBeNull()
  })
})

describe('projection evidence', () => {
  it('labels a single intraperiod balance as measured', () => {
    const at = instant(PERIOD_START + 12 * 60 * 60 * 1000)
    const result = projectLaneLedger(
      budget,
      [],
      [{ lane: budget.lane, sourceEventId: 'balance-noon', at, amount: 90, unit: budget.unit }],
      instant(PERIOD_START + 24 * 60 * 60 * 1000),
    )

    expect(result.reading).toMatchObject({ at, amount: 10, source: 'measured' })
    expect(result.evidence).toEqual([{ at, source: 'measured', sourceEventIds: ['balance-noon'] }])
  })

  it('requires source ids for balance evidence', () => {
    expect(() => projectLaneLedger(
      budget,
      [],
      [{ lane: budget.lane, at: PERIOD_START, amount: 100, unit: budget.unit }],
      MID_PERIOD,
    )).toThrow('source event ids')
  })
})

describe('lane usage identity', () => {
  it('requires source ids for active usage evidence', () => {
    expect(() => projectLaneLedger(
      budget,
      [{ lane: budget.lane, at: instant(PERIOD_START + 1), amount: 3, unit: budget.unit }],
      [],
      MID_PERIOD,
    )).toThrow('source event ids')
  })

  it('scopes source event ids to their lane', () => {
    const result = projectLaneLedger(
      budget,
      [
        { lane: budget.lane, sourceEventId: 'provider-event-1', at: instant(PERIOD_START + 1), amount: 3, unit: budget.unit },
        { lane: 'another-lane', sourceEventId: 'provider-event-1', at: instant(PERIOD_START + 1), amount: 30, unit: budget.unit },
      ],
      [],
      instant(PERIOD_START + 24 * 60 * 60 * 1000),
    )

    expect(result.reading).toMatchObject({ amount: 3, source: 'estimated' })
  })

  it('keeps correction evidence inside its lane', () => {
    const result = projectLaneLedger(
      budget,
      [
        { lane: budget.lane, sourceEventId: 'provider-event-1', at: instant(PERIOD_START + 1), amount: 3, unit: budget.unit },
        { lane: 'another-lane', sourceEventId: 'foreign-correction', correctionOf: 'provider-event-1', at: instant(PERIOD_START + 1), amount: 30, unit: budget.unit },
      ],
      [],
      instant(PERIOD_START + 24 * 60 * 60 * 1000),
    )

    expect(result.evidence.at(-1)?.sourceEventIds).toEqual(['provider-event-1'])
  })
})

function intradayBalanceProjection() {
  const noon = instant(PERIOD_START + 12 * 60 * 60 * 1000)
  const evening = instant(PERIOD_START + 18 * 60 * 60 * 1000)
  const now = instant(PERIOD_START + 24 * 60 * 60 * 1000)
  const result = projectLaneLedger(
    budget,
    [{ lane: budget.lane, sourceEventId: 'after-close-1', at: evening, amount: 4, unit: budget.unit }],
    [
      { lane: budget.lane, sourceEventId: 'balance-open', at: PERIOD_START, amount: 100, unit: budget.unit },
      { lane: budget.lane, sourceEventId: 'balance-noon', at: noon, amount: 90, unit: budget.unit },
    ],
    now,
  )
  return { result, now, noon }
}
