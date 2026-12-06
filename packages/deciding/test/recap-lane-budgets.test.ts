import { describe, expect, it } from 'vitest'

import { recapDataFor } from '../src/recap.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { instant, costPerPoint, hours, mins, percent, zone } from '../src/primitives.js'
import type { IntegrationLaneBudget } from '../src/lane-budget.js'

const now = instant(Date.UTC(2026, 8, 16))
const start = instant(Date.UTC(2026, 8, 1))
const reset = instant(Date.UTC(2026, 9, 1))

const state = () =>
  EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(Date.UTC(2026, 9, 1)),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  })

const budget = (lane: string, billingKind: IntegrationLaneBudget['billingKind']): IntegrationLaneBudget => ({
  lane,
  amount: 100,
  unit: 'USD',
  billingKind,
  period: { startsAt: start, endsAt: reset },
  resetRule: { previousResetAt: start, nextResetAt: reset },
  maxReadingAge: hours(24),
})

describe('recap lane budgets', () => {
  it('shows each lane part, whole, timeline, and forecast', () => {
    const recap = recapDataFor(state(), {
      seeds: [],
      carried: [],
      decisions: [],
      now,
      laneBudgets: [
        { budget: budget('openai', 'subscription'), readings: [{ at: now, amount: 20, unit: 'USD', source: 'measured' as const }] },
        { budget: budget('anthropic', 'credits'), readings: [{ at: now, amount: 80, unit: 'USD', source: 'measured' as const }] },
      ],
    })

    expect(recap.laneBudgetProjection).toEqual([
      expect.objectContaining({
        lane: 'openai',
        billingKind: 'subscription',
        spent: 20,
        whole: 100,
        unit: 'USD',
        timeline: { startsAt: start, resetsAt: reset, daysLeft: 15 },
        forecast: expect.objectContaining({ answer: 'yes' }),
      }),
      expect.objectContaining({
        lane: 'anthropic',
        billingKind: 'credits',
        spent: 80,
        whole: 100,
        unit: 'USD',
        timeline: { startsAt: start, resetsAt: reset, daysLeft: 15 },
        forecast: expect.objectContaining({ answer: 'no' }),
      }),
    ])
  })

  it('shows maybe and the projection reason when a lane has no reading', () => {
    const recap = recapDataFor(state(), {
      seeds: [],
      carried: [],
      decisions: [],
      now,
      laneBudgets: [{ budget: budget('openai', 'subscription'), readings: [] }],
    })

    expect(recap.laneBudgetProjection?.[0]).toMatchObject({
      lane: 'openai',
      spent: null,
      forecast: {
        answer: 'maybe',
        spentPct: null,
        why: 'No usage reading exists for the active reset period.',
      },
    })
  })

  it('omits the lane budget field when there are no integration lanes', () => {
    expect(recapDataFor(state())).not.toHaveProperty('laneBudgetProjection')
  })
})
