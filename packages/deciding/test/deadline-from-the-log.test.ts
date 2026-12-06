/**
 * **A run's cutoff is the one it started with, read back from its own log.**
 *
 * A successor daemon builds its own seed, and the seed's deadline is the next
 * `until` at or after the instant it is planned from. `run.started` carries the
 * deadline the run began against, and replay takes it over the successor's.
 */

import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import {
  costPerPoint,
  eventId,
  instant,
  laneId,
  mins,
  percent,
  runId,
  zone,
} from '../src/primitives.js'

/** 08:00 UTC on 24 August, the cutoff the run started against. */
const TODAY = instant(Date.UTC(2026, 7, 24, 8, 0, 0))
/** 08:00 UTC on 25 August, what a seed planned at 08:10 would say. */
const TOMORROW = instant(Date.UTC(2026, 7, 25, 8, 0, 0))

const seed = (deadline: RunSeed['deadline']): RunSeed => ({
  zone: zone('UTC'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline,
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
})

const claimed: Event = {
  id: eventId('e1'),
  at: instant(Date.UTC(2026, 7, 24, 4, 5, 0)),
  kind: 'run.claimed',
  runId: runId('2026-08-24-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  origin: { kind: 'schedule' },
  causedBy: null,
}

const started = (over: Partial<Extract<Event, { kind: 'run.started' }>>): Event => ({
  id: eventId('e2'),
  at: instant(Date.UTC(2026, 7, 24, 4, 5, 0)),
  kind: 'run.started',
  origin: { kind: 'schedule' },
  causedBy: eventId('e1'),
  ...over,
})

const replay = (events: readonly Event[], from: RunSeed) =>
  events.reduce(reduce, EMPTY_RUN_STATE(from))

describe('the deadline a run started with', () => {
  it('outlives a successor whose seed names the next day', () => {
    const state = replay([claimed, started({ deadline: TODAY })], seed(TOMORROW))
    expect(state.deadline).toBe(TODAY)
  })

  it('stays null for a lane with no cutoff, whatever the seed says', () => {
    const state = replay([claimed, started({ deadline: null })], seed(TOMORROW))
    expect(state.deadline).toBeNull()
  })

  it("leaves the seed's deadline for a line written before the field", () => {
    const state = replay([claimed, started({})], seed(TOMORROW))
    expect(state.deadline).toBe(TOMORROW)
  })
})
