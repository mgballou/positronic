import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import { costPerPoint, eventId, instant, mins, percent, ruleId, zone } from '../src/primitives.js'

const SEED: RunSeed = {
  zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), recapWait: mins(10), refill: false,
}

const base = (id: string, at = 1_000) => ({
  id: eventId(id), at: instant(at), origin: { kind: 'core' as const, rule: ruleId('test') },
  causedBy: null,
})

describe('run lifecycle projections', () => {
  it('records the length of a machine sleep', () => {
    const slept: Event = { ...base('slept'), kind: 'machine.slept', gap: mins(45) }

    expect(reduce(EMPTY_RUN_STATE(SEED), slept).sleptThrough).toBe(mins(45))
  })

  it('records the workspace state and push result at settlement', () => {
    const settled: Event = {
      ...base('settled', 2_000),
      kind: 'workspace.settled',
      dirty: ['packages/deciding/src/reduce/run.ts', 'README.md'],
      push: { kind: 'refused', detail: 'remote rejected the update' },
    }

    expect(reduce(EMPTY_RUN_STATE(SEED), settled).settled).toEqual({
      dirty: ['packages/deciding/src/reduce/run.ts', 'README.md'],
      push: { kind: 'refused', detail: 'remote rejected the update' },
      at: instant(2_000),
    })
  })
})
