import { decide } from '../src/decide.js'
import { describe, expect, it } from 'vitest'
import { EMPTY_RUN_STATE, reduce, replay } from '../src/event.js'
import type { Event, Receipt, RunSeed } from '../src/event.js'
import {
  absPath, agentName, costPerPoint, eventId, instant, mins, percent, ruleId, url, zone,
} from '../src/primitives.js'
import type { Origin } from '../src/queue.js'

const SEED: RunSeed = {
  zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), recapWait: mins(10), refill: false,
}
const CORE: Origin = { kind: 'core', rule: ruleId('reporting') }
const HUMAN: Origin = { kind: 'human', via: 'cli' }
const FIRST_PATH = absPath('/reports/first.md')
const LATER_PATH = absPath('/reports/later.md')
const local = (path = FIRST_PATH): Receipt => ({
  kind: 'local-only', localPath: path, why: 'publisher offline',
})

function receipt(id: string, at: number, origin: Origin, said: Receipt): Event {
  return {
    id: eventId(id), at: instant(at), origin, causedBy: null,
    kind: 'recap.published', recap: 'midnight', receipt: said,
  }
}

const publishing: Event = {
  id: eventId('publishing'), at: instant(1_000), origin: CORE, causedBy: null,
  kind: 'recap.publishing', recap: 'midnight',
}

describe('recap receipts projected from the log', () => {
  it('records a pending publication before any receipt arrives', () => {
    const state = reduce(EMPTY_RUN_STATE(SEED), publishing)
    expect(state.publishing).toEqual({ kind: 'midnight', at: instant(1_000), interrupted: false })
    expect(state.recap).toBeNull()
  })

  it('rejects a receipt for a different recap while publication is pending', () => {
    const pending = reduce(EMPTY_RUN_STATE(SEED), publishing)
    const mismatched: Event = {
      id: eventId('different-pending-recap'), at: instant(2_000), origin: HUMAN, causedBy: null,
      kind: 'recap.published', recap: 'another-run', receipt: local(),
    }

    const state = reduce(pending, mismatched)

    expect(state.publishing).toEqual(pending.publishing)
    expect(state.recap).toBeNull()
  })

  it('clears a pending publication on a core fallback while still waiting for an answer', () => {
    const state = replay([
      publishing, receipt('fallback', 2_000, CORE, local()),
    ], EMPTY_RUN_STATE(SEED))
    expect(state.publishing).toBeNull()
    expect(state.recap).toEqual({
      kind: 'midnight', at: instant(2_000), localPath: FIRST_PATH,
      delivered: false, answered: false,
    })
  })

  it('accepts a human local receipt as an answer even when no URL was published', () => {
    const state = reduce(EMPTY_RUN_STATE(SEED), receipt('answer', 3_000, HUMAN, local()))
    expect(state.recap).toEqual({
      kind: 'midnight', at: instant(3_000), localPath: FIRST_PATH,
      delivered: false, answered: true,
    })
  })

  it('upgrades a local fallback and retains the first receipt time and path', () => {
    const fallback = receipt('fallback', 2_000, CORE, local())
    const published = receipt('published', 3_000, HUMAN, {
      kind: 'published', localPath: LATER_PATH, url: url('https://example.com/recap'), at: instant(3_000),
    })
    const state = replay([publishing, fallback, published], EMPTY_RUN_STATE(SEED))
    expect(state.publishing).toBeNull()
    expect(state.recap).toEqual({
      kind: 'midnight', at: instant(2_000), localPath: FIRST_PATH,
      delivered: true, answered: true,
    })
    const late = reduce(state, receipt('late-local', 4_000, CORE, local(LATER_PATH)))
    expect(late.recap).toEqual(state.recap)
  })

  it('records a published core receipt as delivered while awaiting a reply', () => {
    const published = receipt('core-published', 2_000, CORE, {
      kind: 'published', localPath: FIRST_PATH, url: url('https://example.com/recap'), at: instant(2_000),
    })
    const state = reduce(EMPTY_RUN_STATE(SEED), published)
    expect(state.recap).toMatchObject({ delivered: true, answered: false })
  })

  it('clears a terminal recap publication fault when a later receipt succeeds', () => {
    const failed: Event = {
      id: eventId('recap-failed'), at: instant(2_000),
      kind: 'recap.failed', recap: 'midnight', attempts: 3, code: 'EACCES', message: 'permission denied',
    }
    const recovered = receipt('recap-recovered', 3_000, CORE, local(LATER_PATH))
    const state = replay([failed, recovered], EMPTY_RUN_STATE(SEED))
    expect(state.fault).toBeNull()
    expect(state.faults).toHaveLength(1)
    expect(state.recap).toMatchObject({ kind: 'midnight', localPath: LATER_PATH })
  })

  it('fills the local path on a receipt replayed over older recap state', () => {
    const old = {
      ...EMPTY_RUN_STATE(SEED),
      recap: { kind: 'midnight', at: instant(500), delivered: false, answered: true },
    }
    const state = reduce(old, receipt('new-receipt', 3_000, CORE, local()))
    expect(state.recap).toEqual({
      kind: 'midnight', at: instant(500), localPath: FIRST_PATH,
      delivered: false, answered: true,
    })
  })
})

describe('prompt sends projected from the log', () => {
  it('keeps pending sends uncounted and settles only one on an undelivered outcome', () => {
    const putting: Event = {
      id: eventId('putting'), at: instant(1_000), origin: CORE, causedBy: null,
      kind: 'prompt.putting', prompt: 'queue-empty', to: agentName('assistant'),
    }
    const { putting: _absent, ...old } = EMPTY_RUN_STATE(SEED)
    const pending = replay([
      putting, { ...putting, id: eventId('putting-again') },
      { ...putting, id: eventId('recap-putting'), prompt: 'build-recap' },
    ], old)
    expect(pending.putting).toEqual(['queue-empty', 'queue-empty', 'build-recap'])
    expect(pending.asked).toEqual({})
    const lost: Event = {
      ...putting, id: eventId('lost'), at: instant(2_000),
      kind: 'prompt.undelivered', why: 'pane busy',
    }
    const settled = reduce(pending, lost)
    expect(settled.putting).toEqual(['queue-empty', 'build-recap'])
    expect(settled.asked['queue-empty']).toEqual({ since: instant(2_000), asks: 1, landed: 0 })
    expect(settled.undelivered).toEqual([
      { prompt: 'queue-empty', to: agentName('assistant'), why: 'pane busy', at: instant(2_000) },
    ])
  })
})

it('ends reporting without a receipt when local retries use up the original wait', () => {
  const pending = replay([
    publishing,
    { id: eventId('failed'), at: instant(2_000), kind: 'recap.failed', recap: 'midnight', attempts: 3, message: 'disk full' },
    { ...publishing, id: eventId('retry'), at: instant(1_000 + mins(9)) },
  ], EMPTY_RUN_STATE(SEED))
  const state = { ...pending, phase: 'reporting' as const }
  expect(decide(state, instant(1_000 + mins(9))).commands).toContainEqual(expect.objectContaining({ kind: 'publish' }))
  const end = decide(state, instant(1_000 + mins(10)))
  expect(end.phase).toBe('idle')
  expect(end.events).toContainEqual(expect.objectContaining({ kind: 'recap.undelivered', recap: 'midnight' }))
})
