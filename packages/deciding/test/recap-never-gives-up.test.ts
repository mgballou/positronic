import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant, RunSeed, RunState } from '../src/index.js'
import {
  agentName,
  costPerPoint,
  instant,
  laneId,
  mins,
  percent,
  runId,
  zone,
} from '../src/index.js'

const NOW: Instant = instant(Date.UTC(2026, 8, 16, 3, 50, 0))
const AGENT = agentName('assistant')

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: instant(NOW + mins(120)),
  concurrency: 1,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill: false,
}

const busyLoss = (at: Instant) => ({
  prompt: 'build-recap' as const,
  to: AGENT,
  why: 'the assistant was busy, and this one waits for it',
  at,
})

const reporting = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-16-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  phase: 'reporting',
  recap: { kind: 'midnight', at: NOW, delivered: false, answered: false },
  asked: { 'build-recap': { since: NOW, asks: 3, landed: 0 } },
  undelivered: [
    busyLoss(NOW),
    busyLoss(instant(NOW + mins(1))),
    busyLoss(instant(NOW + mins(2))),
  ],
  ...over,
})

describe('a recap ask that keeps meeting a busy assistant pane', () => {
  it('is re-sent on later ticks past the ordinary resend cap', () => {
    const next = decide(reporting(), instant(NOW + mins(3)))

    expect(next.phase).toBe('reporting')
    expect(next.commands).toContainEqual({ kind: 'wake', prompt: 'build-recap' })
  })

  it('stops re-sending once the pane settles and accepts it', () => {
    const settled = reporting({
      asked: { 'build-recap': { since: NOW, asks: 4, landed: 1 } },
    })

    expect(decide(settled, instant(NOW + mins(3))).commands).not.toContainEqual({
      kind: 'wake',
      prompt: 'build-recap',
    })
  })

  it('names the undelivered recap at the report deadline', () => {
    const final = decide(reporting(), instant(NOW + mins(10)))

    expect(final.phase).toBe('idle')
    expect(final.events).toContainEqual(
      expect.objectContaining({
        kind: 'recap.undelivered',
        recap: 'midnight',
        attempts: 3,
        lastReason: 'the assistant was busy, and this one waits for it',
      }),
    )
  })
})
