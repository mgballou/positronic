/**
 * **The version 1 log projection and version 2 status envelope, as strict schemas** (ADR 0025).
 *
 * This is the wire contract, declared here and not borrowed from `RunState`.
 * `read-model.ts` copies each engine value into it field by field, so an
 * engine type that grows or changes cannot alter what a consumer reads: the
 * copy stops compiling, or `ReadModelV1` refuses the result. Config-derived
 * pool capacity is added by the CLI only in `ReadModelV2`. The JSON Schema
 * files beside this one are generated from them (`pnpm read-model:schema`), and
 * `test/read-model.test.ts` fails when they drift.
 *
 * **Compatibility.** Every object is closed and every field is present; a
 * value that may be missing is `null`, never absent. Within version 1 nothing
 * is removed, renamed, retyped or given a new meaning, and no enum loses a
 * member. Any of those, and any new field or enum member, is a new version.
 */

import { z } from 'zod'

import { LEGACY_ABANDON_REASONS, HELD_REASONS } from './completion.js'
import { PHASES } from './event.js'
import { PROMPT_KINDS } from './prompt.js'

/**
 * The names the JSON Schema files give the shapes used more than once, so
 * each is written out once under `$defs`. Local, not zod's global registry, so
 * loading this module twice cannot collide.
 */
const names = z.registry<{ readonly id: string }>()
const named = <T extends z.ZodType>(id: string, schema: T): T => {
  names.add(schema, { id })
  return schema
}

const instant = z.number().describe('milliseconds since the Unix epoch')
const duration = z.number().describe('a span in milliseconds')
const dollars = z.number().describe('US dollars')
const share = z.number().describe('a percentage, 0 to 100')
const count = z.number().int().nonnegative()
const text = z.string()
const phase = named('Phase', z.enum(PHASES))
const promptKind = named('PromptKind', z.enum(PROMPT_KINDS))
const json = named('Json', z.json())

const Origin = named('Origin', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('schedule') }),
  z.strictObject({ kind: z.literal('source'), source: text }),
  z.strictObject({ kind: z.literal('agent'), session: text }),
  z.strictObject({ kind: z.literal('human'), via: z.enum(['chat', 'cli']) }),
  z.strictObject({ kind: z.literal('core'), rule: text }),
]))
const Said = z.strictObject({ at: instant, by: Origin })

const PushReport = named('PushReport', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pushed'), commits: count }),
  z.strictObject({ kind: z.literal('up-to-date') }),
  z.strictObject({ kind: z.literal('credentials-locked'), detail: text }),
  z.strictObject({ kind: z.literal('refused'), detail: text }),
  z.strictObject({ kind: z.literal('not-attempted'), why: text }),
]))

export const UNRECORDED_FIELDS = ['/run/zone', '/run/deadline', '/pools/configuration', '/window/high', '/window/reset'] as const

const Run = named('Run', z.strictObject({
  id: text.nullable(),
  lane: text.nullable(),
  title: text,
  phase,
  zone: text.nullable().describe('the IANA zone the run reads clock faces in'),
  startedAt: instant.nullable(),
  deadline: instant.nullable().describe('null is a lane with no cutoff, unless /run/deadline is unrecorded'),
  stopped: Said.nullable(),
  grounded: Said.nullable(),
  overran: z.strictObject({ at: instant, phase }).nullable(),
  settled: z.strictObject({ dirty: z.array(text), push: PushReport, at: instant }).nullable(),
  holdUntil: instant.nullable(),
  droppedTail: z.boolean().describe('a truncated last log line was dropped'),
}))

const PoolConfiguration = named('PoolConfiguration', z.strictObject({
  concurrency: z.number().int().nonnegative(),
  parent: text.nullable(),
  arm: text.nullable(),
  benched: z.boolean(),
  budget: z.discriminatedUnion('shape', [
    z.strictObject({ shape: z.literal('window'), ceilingPct: share }),
    z.strictObject({ shape: z.literal('seat') }),
    z.strictObject({ shape: z.literal('metered') }),
  ]).nullable(),
}))

const PoolReading = named('PoolReading', z.discriminatedUnion('shape', [
  z.strictObject({
    shape: z.literal('window'),
    percent: share.nullable(),
    readAt: instant.nullable(),
    paceGap: z.number().nullable(),
    held: z.enum(['five-hour', 'week', 'day-share', 'override']).nullable(),
  }),
  z.strictObject({ shape: z.literal('seat') }),
  z.strictObject({ shape: z.literal('metered') }),
]))

const Pools = named('Pools', z.strictObject({
  configuration: z.record(text, PoolConfiguration).nullable(),
  readings: z.record(text, PoolReading),
  stats: z.array(z.strictObject({
    pool: text,
    starts: z.array(z.strictObject({ chainIndex: count, count })),
    waitedSeconds: z.number().nonnegative(),
    saturationFalls: count,
    faultFalls: count,
  })),
}))

const WeekReading = named('WeekReading', z.strictObject({ percent: share, from: text, readAt: instant, resetAt: instant.nullable() }))

const Window = named('Window', z.strictObject({
  readings: z.array(z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('reading'),
      percent: share,
      resetFace: text.describe("the reset as the pane painted it, such as '4:30am'"),
      resetAt: instant.nullable(),
      weekPercent: share.nullable(),
      weekResetAt: instant.nullable(),
      instrument: z.enum(['payload', 'scrape']).nullable(),
      readAt: instant,
      source: text,
      paneState: z.enum(['working', 'idle', 'done']),
    }),
    z.strictObject({ kind: z.literal('absent'), source: text }),
  ])),
  high: z.strictObject({ percent: share, until: instant, from: text }).nullable(),
  reset: instant.nullable(),
  week: WeekReading.nullable(),
  weekAtStart: WeekReading.nullable(),
  weekReads: z.array(WeekReading),
}))

const Completion = named('Completion', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('finished'), at: instant, outcome: text, next: text.nullable() }),
  z.strictObject({
    kind: z.literal('unchecked'),
    at: instant,
    outcome: text,
    next: text.nullable(),
    problems: z.array(z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('missing-self-check') }),
      z.strictObject({ kind: z.literal('missing-full-flow'), name: text }),
      z.strictObject({ kind: z.literal('failed-check'), name: text }),
    ])),
  }),
  z.strictObject({ kind: z.literal('held'), reason: z.enum(HELD_REASONS) }),
  z.strictObject({
    kind: z.literal('abandoned'),
    at: instant,
    why: z.enum(LEGACY_ABANDON_REASONS),
    lastSignal: z.strictObject({ kind: z.enum(['went-working', 'pane-painted', 'cost-climbed', 'file-changed']), at: instant }),
  }),
  z.strictObject({ kind: z.literal('never-started') }),
  z.strictObject({
    kind: z.literal('supervision'),
    decision: z.enum(['moving', 'status-check', 'approach-change', 'model-step-up', 'task.stuck']),
    model: text.nullable(),
  }),
]))

const row = {
  id: text,
  project: text.nullable(),
  brief: text.describe('the brief path the row names'),
  budget: dollars,
  minutes: duration,
  lock: text.nullable(),
  cwd: text.nullable(),
}

const Row = named('Row', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pending'), ...row }),
  z.strictObject({ kind: z.literal('running'), ...row, pane: text, since: instant }),
  z.strictObject({ kind: z.literal('resolved'), ...row, completion: Completion }),
]))

const Fault = named('Fault', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('harness-unreachable'), detail: text }),
  z.strictObject({ kind: z.literal('workspace-locked'), path: text }),
  z.strictObject({ kind: z.literal('workspace-contended'), path: text, why: text }),
  z.strictObject({ kind: z.literal('credentials-locked'), op: text }),
  z.strictObject({ kind: z.literal('append-failed'), detail: text }),
  z.strictObject({ kind: z.literal('budget-exceeded'), task: text, spent: dollars }),
  z.strictObject({ kind: z.literal('status-line-unparseable'), panes: count }),
  z.strictObject({ kind: z.literal('control-malformed'), path: text, detail: text }),
  z.strictObject({ kind: z.literal('agent-busy'), agent: text, resends: count }),
  z.strictObject({ kind: z.literal('agent-blocked'), agent: text, detail: text, dialog: text }),
  z.strictObject({ kind: z.literal('agent-start-refused'), agent: text, task: text.nullable(), attempts: count, detail: text }),
  z.strictObject({ kind: z.literal('source-dead'), source: text, detail: text }),
  z.strictObject({ kind: z.literal('sentinel-unreadable'), task: text, detail: text }),
  z.strictObject({ kind: z.literal('unknown'), detail: text, snapshot: json }),
]))

const NothingFits = named('NothingFits', z.discriminatedUnion('by', [
  z.strictObject({
    by: z.literal('the-room'),
    at: instant,
    headroom: dollars,
    cheapest: z.strictObject({ task: text, ask: dollars }),
    rolls: instant,
    fresh: dollars,
    verdict: z.enum(['waits-for-the-roll', 'bigger-than-a-window', 'cutoff-comes-first']),
    rows: z.array(z.strictObject({ task: text, ask: dollars })),
  }),
  z.strictObject({
    by: z.literal('the-deadline'),
    at: instant,
    left: duration,
    shortest: z.strictObject({ task: text, needs: duration }),
    rows: z.array(z.strictObject({ task: text, needs: duration })),
    closing: z.boolean(),
  }),
]))

const Blockers = named('Blockers', z.strictObject({
  heldRows: z.array(z.strictObject({ task: text, cwd: text, file: text, why: text })),
  limited: z.array(z.strictObject({ task: text, until: instant, owed: z.boolean(), since: instant.nullable() })),
  runnerWaits: z.array(z.strictObject({ task: text, pool: text, chainIndex: count, since: instant, accountedSeconds: z.number().nonnegative() })),
  locks: z.array(z.strictObject({ lock: text, by: text, run: text.nullable() })),
  fault: z.strictObject({
    fault: Fault,
    since: instant,
    attempts: z.array(z.strictObject({ at: instant, what: text, result: text })),
  }).nullable(),
  faults: z.array(z.strictObject({ fault: Fault, at: instant })),
  nothingFits: NothingFits.nullable(),
  refusedRows: z.array(z.strictObject({ row: text, why: text })),
  unreadFiles: z.array(z.strictObject({ file: text, why: text })),
  world: z.strictObject({
    finished: z.array(text),
    paths: z.array(text),
    signals: z.array(z.strictObject({ source: text, at: instant, kind: text, payload: json })),
  }),
}))

const EscalationAnswer = named('EscalationAnswer', z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('recovered'),
    at: instant,
    commands: z.array(z.enum(['start-task', 'adopt', 'nudge', 'abandon', 'wake', 'continue', 'hold-until', 'requeue', 'publish'])),
    what: text,
  }),
  z.strictObject({ kind: z.literal('stuck'), at: instant, why: text, needsHim: z.boolean() }),
  z.strictObject({ kind: z.literal('rejected'), at: instant, detail: text }),
]))

const Prompts = named('Prompts', z.strictObject({
  asked: z.partialRecord(promptKind, z.strictObject({ since: instant, asks: count, landed: count, answeredAt: instant.nullable() })),
  putting: z.array(promptKind),
  escalation: z.strictObject({
    since: instant,
    id: text.nullable(),
    prompt: promptKind,
    asks: count,
    malformed: count,
    answers: z.array(EscalationAnswer),
  }).nullable(),
  decisions: z.array(z.strictObject({ id: z.number().int() })).describe('ids only: the log keeps no more of a decision'),
  undelivered: z.array(z.strictObject({ prompt: promptKind, to: text, why: text, at: instant })),
  lastSent: z.strictObject({
    prompt: promptKind,
    to: text,
    slots: z.record(text, text),
    fragments: z.array(text).nullable(),
    reroutedAfter: z.number().nullable(),
  }).nullable().describe('the latest prompt.sent; its rendered text is not kept'),
}))

const Produced = named('Produced', z.array(z.strictObject({
  task: text,
  artifacts: z.array(z.strictObject({
    kind: z.enum(['review', 'report', 'finding', 'film', 'screenshot']),
    title: text,
    path: text,
    lead: text.nullable(),
    url: text.nullable(),
  })),
})))

const sections = {
  unrecorded: z.array(z.enum(UNRECORDED_FIELDS)).describe(
    'fields the log cannot answer without the run seed; each is null, and a null not listed here is a real null',
  ),
  run: Run,
  pools: Pools,
  window: Window,
  rows: z.array(Row),
  blockers: Blockers,
  prompts: Prompts,
  produced: Produced,
}

const EffectivePoolCaps = z.array(z.strictObject({
    lane: text,
    pool: text,
    /** `null` means a weekly template owns this lane's cap. */
    cap: z.number().int().nonnegative().nullable(),
    limitedBy: text,
    familyCaps: z.record(text, z.number().int().nonnegative()).nullable(),
  }))

export const ReadModelV1 = z.strictObject({ version: z.literal(1), ...sections })
/** Config-side capacity is outside the run log and is introduced in version 2. */
export const ReadModelV2 = z.strictObject({
  version: z.literal(2),
  ...sections,
  effectivePoolCaps: EffectivePoolCaps,
})

/** Instance snapshot. Times use epoch milliseconds, like the run log. */
const nullableNumber = z.number().nullable()
const nullableText = text.nullable()
export const ReadModelV3 = z.strictObject({
  version: z.literal(3), stale: z.boolean(),
  unrecorded: z.array(text),
  runs: z.array(z.strictObject({
    id: text, harness: nullableText, lane: nullableText, title: nullableText, phase,
    updatedAt: instant, rows: count, openDecisions: count,
  })),
  /** Runs whose logs never ended and that no live daemon holds; not running. Newest first. */
  unended: z.array(z.strictObject({ id: text, updatedAt: instant })),
  handoffs: z.array(z.strictObject({
    id: text, state: z.enum(['queued', 'starting', 'working', 'needs-person', 'done', 'failed', 'stopped']),
    sourceRunId: nullableText, updatedAt: instant,
  })),
  handoffSummary: z.strictObject({ activeCount: count }),
  chat: z.strictObject({ percent: share, weekPercent: nullableNumber }).nullable(),
  pools: z.array(z.strictObject({
    id: text, shape: z.enum(['window', 'seat', 'metered']).nullable(),
    ceilingPct: nullableNumber, percent: nullableNumber, held: nullableText,
    window: nullableText.optional(),
    amount: nullableNumber, whole: nullableNumber, remaining: nullableNumber, unit: nullableText,
    amountReadAt: nullableNumber, amountResetAt: nullableNumber, amountFreshness: z.enum(['fresh', 'stale']).nullable(),
    source: nullableText, resetAt: nullableNumber, readAt: nullableNumber,
    freshness: z.enum(['fresh', 'stale']).nullable(), paceGap: nullableNumber, projectedPct: nullableNumber,
  })),
  displayRunId: nullableText,
  displayRunReason: nullableText,
  displayBudgetPoolId: nullableText,
  displayBudgetPoolReason: nullableText,
  effectivePoolCaps: EffectivePoolCaps,
})

const replace = <K extends keyof typeof sections>(key: K) =>
  z.strictObject({ op: z.literal('replace'), path: z.literal(`/${key}`), value: sections[key] })

/** One line of `positronic status --json --follow`. */
export const ReadModelStreamLineV1 = z.discriminatedUnion('kind', [
  z.strictObject({ version: z.literal(1), kind: z.literal('snapshot'), model: ReadModelV1 }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('patch'),
    changes: z.array(z.discriminatedUnion('path', [
      replace('unrecorded'), replace('run'), replace('pools'), replace('window'),
      replace('rows'), replace('blockers'), replace('prompts'), replace('produced'),
    ])).min(1),
  }),
])

const JSON_SCHEMA = { target: 'draft-2020-12', io: 'output', metadata: names } as const

/** The checked-in JSON Schema files, by name, for consumers in other languages. */
export function readModelJsonSchemas(): Readonly<Record<string, unknown>> {
  return {
    'read-model.schema.json': {
      $id: 'https://positronic.dev/schemas/read-model-v1.json',
      title: 'Positronic run read model, version 1',
      ...z.toJSONSchema(ReadModelV1, JSON_SCHEMA),
    },
    'read-model-v2.schema.json': {
      $id: 'https://positronic.dev/schemas/read-model-v2.json',
      title: 'Positronic run read model, version 2',
      ...z.toJSONSchema(ReadModelV2, JSON_SCHEMA),
    },
    'read-model-v3.schema.json': {
      $id: 'https://positronic.dev/schemas/read-model-v3.json',
      title: 'Positronic instance status, version 3',
      ...z.toJSONSchema(ReadModelV3, JSON_SCHEMA),
    },
    'read-model-stream.schema.json': {
      $id: 'https://positronic.dev/schemas/read-model-stream-v1.json',
      title: 'One line of positronic status --json --follow, version 1',
      ...z.toJSONSchema(ReadModelStreamLineV1, JSON_SCHEMA),
    },
  }
}
