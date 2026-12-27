import { describe, expect, it } from 'vitest'
import {
  QueueRowSchema,
  PositronicConfigSchema,
  ControlFileSchema,
  RecordSchemas,
  SentinelSchema,
  WORK_STATES,
  WorkRecordSchema,
  LaneSchema,
} from '../src/schema.js'
import { generatedSchemas } from '../src/json-schema.js'

describe('engine record contracts', () => {
  it('rejects fields a writer does not know about', () => {
    const writerOutput = {
      id: 'build-site',
      budget: 2,
      minutes: 15,
      lock: null,
      brief: 'briefs/build-site.md',
      typoedBudget: 10,
    }

    expect(QueueRowSchema.safeParse(writerOutput).success).toBe(false)
  })

  it('refuses unknown keys in each top-level record', () => {
    for (const schema of Object.values(RecordSchemas)) {
      expect(schema.safeParse({ unexpected: true }).success).toBe(false)
    }
  })

  it('requires the sentinel status and produced list', () => {
    expect(SentinelSchema.safeParse({ task: 'build-site', outcome: 'Done' }).success).toBe(false)
  })

  it('rejects malformed produced declarations in a sentinel', () => {
    const sentinel = {
      task: 'build-site',
      finished_at: '2026-10-11T01:00:00-04:00',
      elapsed_minutes: 12,
      status: 'done',
      outcome: 'Built the site',
      next: null,
      produced: [{ kind: 'film', title: 'Run', path: 'out/run.mp4' }],
      checks: [],
    }

    expect(SentinelSchema.safeParse(sentinel).success).toBe(false)
  })

  it('records every work origin with lane, harness, model resolution, return address, cost, and sentinel', () => {
    const base = {
      id: 'work-1',
      repo: '/tmp/positronic',
      brief: 'briefs/work.md',
      harness: 'codex',
      integrationLane: 'night',
      model: { requested: 'gpt', resolved: 'gpt', resolution: 'explicit' },
      returnAddress: { role: 'operator', instance: 'desk' },
      state: 'queued',
      createdAt: '2026-10-10T01:00:00-04:00',
      cost: { dollars: null, tokens: null },
      sentinel: null,
    } as const

    for (const origin of ['run', 'chat'] as const) {
      expect(WorkRecordSchema.safeParse({ ...base, origin }).success).toBe(true)
    }
    const handoff = {
      ...base,
      id: 'handoff-1',
      origin: 'handoff',
      handoff: {
        sessionId: null, stops: [], completedStops: [], atStop: null, lastReply: null, failure: null, reports: [],
      },
    } as const
    expect(WorkRecordSchema.safeParse(handoff).success).toBe(true)
    expect(WorkRecordSchema.safeParse({ ...base, id: 'handoff-2', origin: 'handoff' }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({ ...handoff, handoff: { ...handoff.handoff, kind: 'legacy' } }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({
      ...base,
      origin: 'chat',
      cost: { dollars: 2, tokens: null },
      costReadings: [
        { at: '2026-10-10T01:30:00-04:00', dollars: 1, tokens: null },
        { at: '2026-10-10T02:00:00-04:00', dollars: 2, tokens: null },
      ],
    }).success).toBe(true)
    expect(WorkRecordSchema.safeParse({
      ...base,
      returnAddress: { role: 'chat', pane: 'chat-pane' },
    }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({
      ...base,
      returnAddress: { role: 'chat', instance: null },
    }).success).toBe(false)
  })

})

describe('pool-cap control record', () => {
  it('allows a pool hold and resumption but refuses negative caps', () => {
    expect(ControlFileSchema.safeParse({
      kind: 'pool-cap-change',
      runId: 'run-1',
      origin: { kind: 'human', via: 'cli' },
      change: { pool: 'codex', lane: 'night', previous: 0, next: 1 },
    }).success).toBe(true)
    expect(ControlFileSchema.safeParse({
      kind: 'pool-cap-change',
      runId: 'run-1',
      origin: { kind: 'human', via: 'cli' },
      change: { pool: 'codex', lane: 'night', previous: 2, next: 0 },
    }).success).toBe(true)
    expect(ControlFileSchema.safeParse({
      kind: 'pool-cap-change',
      runId: 'run-1',
      origin: { kind: 'human', via: 'cli' },
      change: { pool: 'codex', lane: 'night', previous: 2, next: -1 },
    }).success).toBe(false)
  })
})

describe('the one work-record contract', () => {
  it('uses one origin and state vocabulary and requires ask detail by work-record id', () => {
    const base = {
      id: 'work-ask', repo: '/tmp/project', brief: 'brief', harness: 'codex', integrationLane: null,
      model: { requested: null, resolved: null, resolution: 'unresolved' }, returnAddress: null,
      state: 'queued', createdAt: '2026-10-10T01:00:00-04:00', cost: { dollars: null, tokens: null }, sentinel: null,
    } as const
    for (const origin of ['run', 'chat'] as const) {
      expect(WorkRecordSchema.safeParse({ ...base, origin }).success).toBe(true)
    }
    expect(WorkRecordSchema.safeParse({
      ...base, id: 'handoff-1', origin: 'handoff', integrationLane: 'day',
      returnAddress: { role: 'chat', instance: 'desk' },
      handoff: { sessionId: null, stops: [], completedStops: [], atStop: null, lastReply: null, failure: null, reports: [] },
    }).success).toBe(true)
    for (const state of WORK_STATES) {
      expect(WorkRecordSchema.safeParse({ ...base, origin: 'run', state }).success).toBe(true)
    }
    expect(WorkRecordSchema.safeParse({
      ...base, origin: 'ask', ask: { prompt: 'Where should this go?', answer: null },
    }).success).toBe(true)
    expect(WorkRecordSchema.safeParse({ ...base, origin: 'ask' }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({
      ...base, origin: 'ask', ask: { prompt: 'Question', answer: null, kind: 'legacy' },
    }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({ ...base, origin: 'lane-row' }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({ ...base, origin: 'chat-work' }).success).toBe(false)
    expect(WorkRecordSchema.safeParse({ ...base, origin: 'run', status: 'queued' }).success).toBe(false)
    expect(Object.hasOwn(RecordSchemas, 'handoff')).toBe(false)
    expect(Object.hasOwn(RecordSchemas, 'handoffWorkRecord')).toBe(false)
    expect(generatedSchemas.workRecord).toMatchObject({
      oneOf: expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({ origin: { type: 'string', const: 'ask' } }),
          required: expect.arrayContaining(['ask']),
        }),
        expect.objectContaining({
          properties: expect.objectContaining({ origin: { type: 'string', const: 'handoff' } }),
          required: expect.arrayContaining(['integrationLane', 'returnAddress', 'handoff']),
        }),
      ]),
    })
  })
})

describe('the instance config', () => {
  const initConfig = {
    name: 'nova', folder: '/tmp/nova', session: 'nova',
    chat: { harness: 'codex' }, tasks: { harnesses: ['codex'] },
    roots: { claude: '/tmp/c/claude', cursor: '/tmp/c/cursor', copilot: '/tmp/c/copilot', codex: '/tmp/c/codex', pi: '/tmp/c/pi', opencode: '/tmp/c/opencode' },
    scope: { repos: ['/tmp/nova'], recall: '/tmp/nova/recall', vault: '/tmp/nova/vault' },
  }

  it('validates init output and supplies its defaults', () => {
    expect(PositronicConfigSchema.parse(initConfig)).toMatchObject({
      name: 'nova', chat: { harness: 'codex' }, tasks: { harnesses: ['codex'] },
      lanes: [], recall: false, seeds: { rate: 1, ceiling: 85 },
    })
  })

  it('keeps daemon settings in the same config contract', () => {
    expect(PositronicConfigSchema.safeParse({
      ...initConfig,
      pools: { codex: { concurrency: 2 } },
      taskAgents: { default: { kind: 'codex' } },
      lanes: [
        { name: 'night', at: '23:00', until: '07:00', on: true, pool: 'codex', familyCaps: { sol: 1 } },
        { name: 'noon', at: '22:00', until: '08:00', on: true, pool: 'codex', familyCaps: { sol: 1 } },
      ],
    }).success).toBe(true)
  })

  it('accepts lane project rules and bounds percentages', () => {
    const accepts = (rules: object) => PositronicConfigSchema.safeParse({
      ...initConfig, lanes: [{ name: 'night', at: '23:00', on: true, ...rules }],
    }).success
    expect(accepts({ share: { site: 50 }, only: ['site'], selfWorkCapPct: 0 })).toBe(true)
    expect(accepts({ shares: { site: 100 } })).toBe(true)
    expect(accepts({ share: {}, shares: {} })).toBe(false)
    expect(accepts({ share: { site: -1 } })).toBe(false)
    expect(accepts({ selfWorkCapPct: 101 })).toBe(false)
    expect(accepts({ only: [''] })).toBe(false)
  })

  it('accepts the weekly schedule fields used by the daemon', () => {
    expect(PositronicConfigSchema.safeParse({
      ...initConfig,
      lanes: [{ name: 'daily', at: '00:00', until: '23:59', on: true, weekly: { template: '/tmp/weekly.json', queue: '/tmp/queue.json' } }],
    }).success).toBe(true)
  })

  it('rejects unknown keys and duplicate lane starts', () => {
    expect(PositronicConfigSchema.safeParse({ ...initConfig, paneName: 'other' }).success).toBe(false)
    expect(PositronicConfigSchema.safeParse({
      ...initConfig,
      lanes: [{ name: 'night', at: '23:00', on: true }, { name: 'day', at: '23:00', on: true }],
    }).success).toBe(false)
  })
})

describe('the persisted sentinel shape', () => {
  it('accepts the full shape and normalizes older records without checks', () => {
    const sentinel = {
      task: 'build-site', finished_at: '2026-10-11T01:00:00-04:00', elapsed_minutes: null,
      status: 'done', outcome: 'Built the site', next: null, produced: [], checks: [],
    }
    expect(SentinelSchema.safeParse(sentinel).success).toBe(true)
    const old = { ...sentinel, checks: undefined }
    expect(SentinelSchema.parse(old).checks).toEqual([])
  })
})

describe('sentinel checks', () => {
  it('reads sentinel checks and refuses one with no evidence', () => {
    const sentinel = {
      task: 'build-site',
      finished_at: '2026-10-11T01:00:00-04:00',
      elapsed_minutes: 12,
      status: 'done',
      outcome: 'Built the site',
      next: null,
      produced: [],
      checks: [],
    }
    const check = { kind: 'self-check', name: 'against the brief', result: 'passed', evidence: 'ran' }

    expect(SentinelSchema.safeParse(sentinel).success).toBe(true)
    expect(SentinelSchema.safeParse({ ...sentinel, checks: [check] }).success).toBe(true)
    expect(SentinelSchema.safeParse({
      ...sentinel,
      checks: [{ kind: 'self-check', name: 'against the brief', result: 'passed' }],
    }).success).toBe(false)
  })
})

describe('lane family keys', () => {
  it('accepts family caps and expensive family defaults in lane config', () => {
    expect(LaneSchema.safeParse({
      name: 'night',
      on: true,
      pool: 'subscription',
      familyCaps: { sol: 2 },
      expensiveFamilies: ['astra'],
      modelFamilies: [
        { family: 'sol', models: [{ id: 'gpt-6.1-sol' }] },
        { family: 'astra', models: [{ id: 'astra-1' }] },
      ],
    }).success).toBe(true)
    expect(LaneSchema.safeParse({
      name: 'night',
      on: true,
      familyCaps: { sol: -1 },
    }).success).toBe(false)
  })

  it('rejects a cap for a family the lane does not declare', () => {
    expect(LaneSchema.safeParse({
      name: 'night',
      on: true,
      familyCaps: { madeup: 1 },
    }).success).toBe(false)
  })
})
