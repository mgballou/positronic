import { describe, expect, it } from 'vitest'

import { EMPTY_RUN_STATE, reduce, replay } from '../src/event.js'
import type { Event, RunSeed } from '../src/event.js'
import type { Origin } from '../src/queue.js'
import {
  absPath,
  agentName,
  costPerPoint,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  spentShareOf,
  url,
  zone,
} from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'

const T0 = instant(1_787_461_650_000)
const T1 = instant(1_787_461_651_000)
const T2 = instant(1_787_461_652_000)
const ASSISTANT = agentName('the-assistant')

const SEED_FIELDS: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const SEED = EMPTY_RUN_STATE(SEED_FIELDS)

const caused = (
  id: string,
  at: Instant,
  origin: Origin = { kind: 'core', rule: ruleId('test') },
) => ({
  id: eventId(id),
  at,
  origin,
  causedBy: null,
})

const plain = (id: string, at: Instant) => ({ id: eventId(id), at })

describe('prompt and recap projections', () => {
  it('keeps a raised prompt in flight until its answer lands', () => {
    const putting: Event = {
      ...caused('putting', T0),
      kind: 'prompt.putting',
      prompt: 'queue-empty',
      to: ASSISTANT,
    }
    const sent: Event = {
      ...caused('sent', T1),
      kind: 'prompt.sent',
      prompt: 'queue-empty',
      to: ASSISTANT,
      slots: {},
    }

    const pending = reduce(SEED, putting)
    expect(pending.putting).toEqual(['queue-empty'])
    expect(pending.asked['queue-empty']).toBeUndefined()

    const answered = reduce(pending, sent)
    expect(answered.putting).toEqual([])
    expect(answered.asked['queue-empty']).toEqual({ since: T1, asks: 1, landed: 1 })
  })

  it('records a refused prompt and leaves a duplicate attempt in flight', () => {
    const first: Event = {
      ...caused('putting-1', T0),
      kind: 'prompt.putting',
      prompt: 'feed-queue',
      to: ASSISTANT,
    }
    const second: Event = {
      ...caused('putting-2', T1),
      kind: 'prompt.putting',
      prompt: 'feed-queue',
      to: ASSISTANT,
    }
    const refused: Event = {
      ...caused('refused', T2),
      kind: 'prompt.undelivered',
      prompt: 'feed-queue',
      to: ASSISTANT,
      why: 'pane was busy',
    }

    const state = reduce(reduce(reduce(SEED, first), second), refused)
    expect(state.undelivered).toEqual([
      { prompt: 'feed-queue', to: ASSISTANT, why: 'pane was busy', at: T2 },
    ])
    expect(state.asked['feed-queue']).toEqual({ since: T2, asks: 1, landed: 0 })
    expect(state.putting).toEqual(['feed-queue'])
  })

  it('settles the intent of an idle-pool ask without counting it as the lane’s own', () => {
    const putting: Event = { ...caused('putting', T0), kind: 'prompt.putting', prompt: 'queue-empty', to: ASSISTANT }
    const sent: Event = { ...caused('sent', T1), kind: 'prompt.sent', prompt: 'queue-empty', to: ASSISTANT, slots: { idlePool: 'codex' } }

    const state = reduce(reduce(SEED, putting), sent)
    expect(state.putting).toEqual([])
    expect(state.idlePoolsAsked).toEqual(['codex'])
    expect(state.asked['queue-empty']).toBeUndefined()
  })

})

describe('recap projection', () => {
  it('marks a recap publish stalled until a receipt arrives, then keeps the first receipt facts', () => {
    const publishing: Event = {
      ...caused('publishing', T0),
      kind: 'recap.publishing',
      recap: 'nightly',
    }
    const localReceipt: Event = {
      ...caused('local', T1),
      kind: 'recap.published',
      recap: 'nightly',
      receipt: { kind: 'local-only', localPath: absPath('/tmp/first.md'), why: 'no publisher' },
    }
    const deliveredReceipt: Event = {
      ...caused('delivered', T2, { kind: 'human', via: 'chat' }),
      kind: 'recap.published',
      recap: 'nightly',
      receipt: {
        kind: 'published',
        url: url('https://example.test/recap'),
        localPath: absPath('/tmp/second.md'),
        at: T2,
      },
    }

    const open = reduce(SEED, publishing)
    expect(open.publishing).toEqual({ kind: 'nightly', at: T0, interrupted: false })

    const local = reduce(open, localReceipt)
    expect(local.publishing).toBeNull()
    expect(local.recap).toEqual({
      kind: 'nightly',
      at: T1,
      localPath: '/tmp/first.md',
      delivered: false,
      answered: false,
    })

    const delivered = reduce(local, deliveredReceipt)
    expect(delivered.recap).toEqual({
      kind: 'nightly',
      at: T1,
      localPath: '/tmp/first.md',
      delivered: true,
      answered: true,
    })
  })
})

describe('reading projections', () => {
  it('anchors the first weekly read and keeps it when later and out-of-order reads arrive', () => {
    const started = { ...SEED, startedAt: T0 }
    const first: Event = {
      ...plain('week-1', T1),
      kind: 'week.read',
      percent: percent(12),
      from: paneId('wG:p1'),
    }
    const repeated: Event = {
      ...plain('week-2', T2),
      kind: 'week.read',
      percent: percent(12),
      from: paneId('wG:p1'),
      resetAt: null,
    }
    const outOfOrder: Event = {
      ...plain('week-older', T0),
      kind: 'week.reissued',
      percent: percent(9),
      from: paneId('wG:p2'),
      resetAt: null,
      agreeing: 2,
    }

    const state = replay([first, repeated, outOfOrder], started)
    expect(state.weekReads).toEqual([
      { percent: 12, from: 'wG:p1', readAt: T1, resetAt: null },
      { percent: 12, from: 'wG:p1', readAt: T2, resetAt: null },
      { percent: 9, from: 'wG:p2', readAt: T0, resetAt: null },
    ])
    expect(state.week).toEqual({ percent: 9, from: 'wG:p2', readAt: T0, resetAt: null })
    expect(state.weekAtStart).toEqual({ percent: 12, from: 'wG:p1', readAt: T1, resetAt: null })
  })

  it('stores a read for a pool not yet present and stamps window readings with the event time', () => {
    const read: Event = {
      ...plain('pool-read', T1),
      kind: 'pool.budget_read',
      pool: 'new-pool',
      reading: { shape: 'window', percent: spentShareOf(percent(42)) },
    }
    const seatRead: Event = {
      ...plain('seat-read', T2),
      kind: 'pool.budget_read',
      pool: 'seat-pool',
      reading: { shape: 'seat' },
    }

    const state = replay([read, seatRead], SEED)
    expect(state.poolReadings).toEqual({
      'new-pool': { shape: 'window', percent: 42, readAt: T1 },
      'seat-pool': { shape: 'seat' },
    })
  })

})

describe('usage reading projection', () => {
  it('keeps readings from the run install and ignores another install', () => {
    const install = { agent: 'assistant', configPath: '/tmp/assistant.config.json' }
    const stateWithInstall = { ...SEED, install }
    const reading = (agent: string, configPath: string) => ({
      install: { agent, configPath },
      runner: 'claude' as const,
      unit: 'tokens' as const,
      window: '5h',
      used: 12,
      remaining: 88,
      resetAt: null,
      readAt: T1,
      source: 'usage file',
      unavailableReason: null,
    })
    const matchingReading = reading('assistant', install.configPath)
    const matching: Event = {
      ...plain('usage-match', T1),
      kind: 'usage.read',
      reading: matchingReading,
    }
    const other: Event = {
      ...plain('usage-other', T2),
      kind: 'usage.read',
      reading: reading('assistant', '/tmp/other.config.json'),
    }

    const state = replay([matching, other], stateWithInstall)
    expect(state.usage).toEqual([matchingReading])
  })
})
