import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import { costPerPoint, eventId, instant, mins, percent, ruleId, zone } from '../src/primitives.js'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const caused = (id: string, n: number) => ({
  id: eventId(id),
  at: instant(1_787_461_650_000 + n * 1_000),
  origin: { kind: 'core' as const, rule: ruleId('test') },
  causedBy: null,
})

const escalation = (id: string, n: number): Event => ({
  ...caused(id, n),
  kind: 'fault.escalated',
  prompt: 'queue-empty',
})

const replayed = (events: readonly Event[]) => replay(events, EMPTY_RUN_STATE(SEED))

const lockStillHeld: Event = {
  ...caused('rejected-before-stuck', 1),
  kind: 'recovery.rejected',
  detail: 'The lock is still held',
}

describe('recovery answers in the fault reducer', () => {
  it('keeps a rejected recovery with the open escalation', () => {
    const state = replayed([
      escalation('escalate-rejected', 0),
      { ...caused('rejected', 1), kind: 'recovery.rejected', detail: 'Still blocked by the lock' },
    ])

    expect(state.escalation?.answers).toEqual([
      {
        kind: 'rejected',
        at: instant(1_787_461_651_000),
        detail: 'Still blocked by the lock',
      },
    ])
  })

  it('keeps a stuck recovery and records whether the owner is needed', () => {
    const state = replayed([
      escalation('escalate-stuck', 0),
      {
        ...caused('stuck', 1),
        kind: 'recovery.stuck',
        why: 'The command made no progress',
        needsHim: true,
      },
    ])

    expect(state.escalation?.answers).toEqual([
      {
        kind: 'stuck',
        at: instant(1_787_461_651_000),
        why: 'The command made no progress',
        needsHim: true,
      },
    ])
  })

  it('keeps earlier answers when a later recovery gets stuck', () => {
    const earlier = replayed([escalation('escalate-answer-history', 0), lockStillHeld])
    const withStuck = replayed([
      escalation('escalate-answer-history', 0),
      lockStillHeld,
      {
        ...caused('stuck-after-rejected', 2),
        kind: 'recovery.stuck',
        why: 'The command made no progress',
        needsHim: true,
      },
    ])

    expect(withStuck.escalation?.answers).toEqual([
      {
        kind: 'rejected',
        at: instant(1_787_461_651_000),
        detail: 'The lock is still held',
      },
      {
        kind: 'stuck',
        at: instant(1_787_461_652_000),
        why: 'The command made no progress',
        needsHim: true,
      },
    ])
    expect(earlier.escalation?.answers).toEqual([
      {
        kind: 'rejected',
        at: instant(1_787_461_651_000),
        detail: 'The lock is still held',
      },
    ])
  })

  it('does not attach an answer when no escalation is open', () => {
    const state = replayed([
      { ...caused('unattached-rejected', 0), kind: 'recovery.rejected', detail: 'No question is open' },
      {
        ...caused('unattached-stuck', 1),
        kind: 'recovery.stuck',
        why: 'No question is open',
        needsHim: false,
      },
    ])

    expect(state.escalation).toBeNull()
  })
})
