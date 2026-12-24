import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { ReadModelStreamLineV1, ReadModelV1, ReadModelV2, applyReadModelEvents, readModelEvents, readModelOf, readModelOfLog, streamLineOf } from '../src/read-model.js'
import { readModelJsonSchemas } from '../src/read-model-schema.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import type { Event } from '../src/event.js'
import { clockFace, costPerPoint, dollars, eventId, instant, mins, paneId, percent, taskId, zone } from '../src/primitives.js'
import type { WindowReading } from '../src/window.js'
import { asRunState } from './fixtures/bind.js'
import {
  CHECKPOINT_1,
  CHECKPOINT_2,
  CHECKPOINT_3,
  CHECKPOINT_4,
  CHECKPOINT_5,
} from './fixtures/2026-08-23.js'
import { AUGUST_27_AT_0103 } from './fixtures/august-27-at-0103.js'

const schemaFile = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
const matchesSchema = (value: unknown) => ReadModelV1.safeParse(value).success

const seedArgs = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.35),
  ceiling: percent(85),
  deadline: instant(1_787_832_000_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const seed = () =>
  EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.35),
    ceiling: percent(85),
    deadline: instant(1_787_832_000_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  })

const fixtureLog: readonly Event[] = AUGUST_27_AT_0103.reads.map((read) => ({
  id: eventId(read.id),
  at: instant(read.at),
  kind: 'window.read',
  readings: read.readings.map((reading): WindowReading =>
    reading.kind === 'absent'
      ? { kind: 'absent', source: paneId(reading.source) }
      : {
          ...reading,
          percent: percent(reading.percent),
          resetFace: clockFace(reading.resetFace),
          readAt: instant(reading.readAt),
          source: paneId(reading.source),
        },
  ),
}))

describe('versioned read model', () => {
  it('projects replayed fixture state into JSON that can answer the status questions', () => {
    const state = replay(fixtureLog, seed())
    const json = JSON.stringify(readModelOf(state))
    const pageData: unknown = JSON.parse(json)

    expect(matchesSchema(pageData)).toBe(true)
    expect(pageData).toMatchObject({ version: 1, run: { phase: 'idle' }, rows: [] })
    expect(pageData).toMatchObject({
      pools: { readings: {} },
      window: { readings: expect.arrayContaining([expect.objectContaining({ percent: 66 })]) },
      blockers: { heldRows: [], limited: [], runnerWaits: [], locks: [], refusedRows: [] },
      prompts: { asked: {}, putting: [], decisions: [], undelivered: [] },
      produced: [],
    })
    expect(json).not.toContain('RunState')
  })

  it('round-trips row states, blocker evidence, open decisions and produced fields from a fixture run', () => {
    const pageData: unknown = JSON.parse(JSON.stringify(readModelOf(asRunState(CHECKPOINT_1.state))))

    expect(pageData).toMatchObject({
      rows: expect.arrayContaining([
        expect.objectContaining({ kind: 'running' }),
        expect.objectContaining({ kind: 'pending' }),
        expect.objectContaining({ kind: 'resolved' }),
      ]),
      blockers: { locks: [{ lock: 'gpu' }] },
      prompts: { decisions: expect.arrayContaining([{ id: 1 }]) },
      produced: expect.any(Array),
    })
  })

  it('matches the JSON Schema for the seeded run and each fixture checkpoint', () => {
    const states = [
      seed(),
      asRunState(CHECKPOINT_1.state),
      asRunState(CHECKPOINT_2.state),
      asRunState(CHECKPOINT_3.state),
      asRunState(CHECKPOINT_4.state),
      asRunState(CHECKPOINT_5.state),
    ]

    for (const state of states) expect(matchesSchema(readModelOf(state))).toBe(true)
  })

  it('projects the zone and pools of the seed a run log was replayed onto', () => {
    const lines = [JSON.stringify({ id: 'event-1', at: 1_791_091_200_000, kind: 'run.claimed', runId: 'r', lane: 'night', title: 'Night run' })]
    const london = { ...seedArgs, zone: zone('Europe/London'), pools: { example: { concurrency: 2 } } }

    const model = readModelOfLog(lines, london)

    expect(model.run.zone).toBe('Europe/London')
    expect(model.pools.configuration).toMatchObject({ example: { concurrency: 2 } })
    expect(model.unrecorded).toEqual([])
  })

  it('validates a held pool in the seeded projection', () => {
    const model = ReadModelV1.parse(readModelOfLog([], { ...seedArgs, pools: { claude: { concurrency: 0 } } }))

    expect(model.pools.configuration).toMatchObject({ claude: { concurrency: 0 } })
  })

  it('names every seed-derived field unrecorded when the run log is replayed without its seed', () => {
    const lines = [JSON.stringify({ id: 'event-1', at: 1_791_091_200_000, kind: 'run.claimed', runId: 'r', lane: 'night', title: 'Night run' })]

    const model = readModelOfLog(lines, null)

    expect(model.run.zone).toBeNull()
    expect(model.pools.configuration).toBeNull()
    expect(model.unrecorded).toEqual(['/run/zone', '/run/deadline', '/pools/configuration', '/window/high', '/window/reset'])
  })
})

describe('read-model stream', () => {
  it('applies each patch onto the snapshot to give the fresh snapshot, latest prompt included', () => {
    const line = (n: number, event: Readonly<Record<string, unknown>>) => JSON.stringify({ id: `event-${n}`, at: 1_791_091_200_000 + n, ...event })
    const claimed = line(1, { kind: 'run.claimed', runId: 'r', lane: 'night', title: 'Night run' })
    const first = line(2, { kind: 'prompt.sent', prompt: 'queue-empty', to: 'assistant-core', slots: { available: '4' } })
    const second = line(3, { kind: 'prompt.sent', prompt: 'feed-queue', to: 'assistant-core', slots: { rows: '2' }, fragments: ['queue-summary'] })
    const models = [[claimed], [claimed, first], [claimed, first, second]].map((lines) => readModelOfLog(lines, null))

    let model = models[0] ?? readModelOfLog([], null)
    for (const fresh of models.slice(1)) {
      model = applyReadModelEvents(model, readModelEvents(model, fresh))
      expect(model).toEqual(fresh)
    }
    expect(model.prompts.lastSent).toMatchObject({ prompt: 'feed-queue', fragments: ['queue-summary'] })
  })

  it('emits only changed top-level read-model fields', () => {
    const before = seed()
    const task = taskId('new-row')
    const after = {
      ...before,
      queue: [{ id: task, budget: dollars(4), minutes: mins(10), brief: 'queue/briefs/new-row.md', lock: null }],
    }
    const changes = readModelEvents(readModelOf(before), readModelOf(after))

    expect(changes).toEqual([{ op: 'replace', path: '/rows', value: expect.any(Array) }])
  })

  it('opens a stream with a snapshot and stays silent when nothing moved', () => {
    const model = readModelOf(seed())

    expect(streamLineOf(null, model)).toEqual({ version: 1, kind: 'snapshot', model })
    expect(streamLineOf(model, model)).toBeNull()
  })
})

describe('read-model v1 contract', () => {
  const valid = () => {
    const model = readModelOf(asRunState(CHECKPOINT_1.state), {
      lastSent: { prompt: 'queue-empty', to: 'assistant-core', slots: { available: '4' }, fragments: null, reroutedAfter: null },
    })
    return JSON.parse(JSON.stringify(model)) as Record<string, Record<string, unknown>>
  }
  const breaking: readonly (readonly [string, (model: Record<string, Record<string, unknown>>) => void])[] = [
    ['an empty row', (model) => { model.rows = [{}] as never }],
    ['a running row with no pane', (model) => { model.rows = [{ ...(model.rows as never as Record<string, unknown>[]).find((row) => row.kind === 'running'), pane: undefined }] as never }],
    ['an empty artifact', (model) => { model.produced = [{ task: 't', artifacts: [{}] }] as never }],
    ['a phase the engine has not got', (model) => { model.run = { ...model.run, phase: 'napping' } }],
    ['a field the contract does not name', (model) => { model.run = { ...model.run, mood: 'fine' } }],
    ['a numeric prompt slot', (model) => { model.prompts = { ...model.prompts, lastSent: { prompt: 'queue-empty', to: 'assistant-core', slots: { available: 4 } } } }],
    ['a fault kind the engine has not got', (model) => { model.blockers = { ...model.blockers, faults: [{ fault: { kind: 'gremlins' }, at: 1 }] } }],
  ]

  it('accepts the model the projection makes', () => {
    expect(matchesSchema(valid())).toBe(true)
  })

  it('keeps config-derived pool caps in read-model version 2', () => {
    const model = valid()
    expect(ReadModelV1.safeParse({ ...model, effectivePoolCaps: [] }).success).toBe(false)
    expect(ReadModelV2.safeParse({ ...model, version: 2, effectivePoolCaps: [] }).success).toBe(true)
  })

  for (const [name, breakIt] of breaking) {
    it(`refuses ${name}`, () => {
      const model = valid()
      breakIt(model)
      expect(matchesSchema(JSON.parse(JSON.stringify(model)))).toBe(false)
    })
  }

  it('refuses a stream patch of the version, and a patch that changes nothing', () => {
    expect(ReadModelStreamLineV1.safeParse({ version: 1, kind: 'patch', changes: [{ op: 'replace', path: '/version', value: 2 }] }).success).toBe(false)
    expect(ReadModelStreamLineV1.safeParse({ version: 1, kind: 'patch', changes: [] }).success).toBe(false)
  })

  it('keeps the checked-in JSON Schema files generated from the contract', () => {
    for (const [name, generated] of Object.entries(readModelJsonSchemas()))
      expect(schemaFile(name), `${name} is stale: run pnpm read-model:schema`).toBe(`${JSON.stringify(generated, null, 2)}\n`)
  })
})
