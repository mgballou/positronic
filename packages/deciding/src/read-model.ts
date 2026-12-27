/**
 * §9, ADR 0021 and ADR 0025 — **the version 1 read model is a projection of
 * the run log.** Its contract is `ReadModelV1` in `read-model-schema.ts`;
 * this file fills it from a reduced `RunState` and the few raw lines
 * `RunState` does not keep, and turns two models into a patch.
 */

import type { z } from 'zod'

import { EMPTY_RUN_STATE, queueView, replayLines } from './event.js'
import type { Event, RunSeed, RunState } from './event.js'
import { claudeWindowCeiling } from './headroom.js'
import type { CodexAccountSnapshot, PoolBudgetReading } from './pool-budget.js'
import { costPerPoint, mins, percent, zone } from './primitives.js'
import { PROMPT_KINDS } from './prompt.js'
import { ReadModelStreamLineV1, ReadModelV1, ReadModelV2, UNRECORDED_FIELDS } from './read-model-schema.js'
import { blockersView, poolsView, producedView, promptsView, recapView, rowView, runView, windowView } from './read-model-views.js'

export { ReadModelStreamLineV1, ReadModelV1, ReadModelV2, UNRECORDED_FIELDS }

/**
 * **The fields a replay cannot answer without the run's own seed.**
 *
 * The seed is frozen when the run is claimed and the log does not record it,
 * so a reader that has only the log has no zone and no pools. The deadline is
 * the exception when `run.started` carried one. The window's high and reset
 * are resolved from clock faces in the zone, so they are unknown with it.
 * Each is null in the model and named in `unrecorded`, so a consumer can tell
 * *not recorded* from a real null.
 */
export type UnrecordedField = (typeof UNRECORDED_FIELDS)[number]

export type ReadModel = z.infer<typeof ReadModelV1>
export type ReadModelWithPoolCaps = z.infer<typeof ReadModelV2>

/**
 * **One line of `positronic status --json --follow`.** A consumer keeps the
 * last snapshot and applies each patch to it in order. The stream remains
 * version 1; `status --json` adds config-side pool caps in version 2.
 */
export type ReadModelStreamLine = z.infer<typeof ReadModelStreamLineV1>

/** One JSON Patch `replace` of a whole section, as RFC 6902 spells it. */
export type ReadModelEvent = Extract<ReadModelStreamLine, { kind: 'patch' }>['changes'][number]

/** Every top-level field but `version`. Version 1 has all of them always, so a patch only replaces. */
export const READ_MODEL_SECTIONS = ['unrecorded', 'run', 'pools', 'window', 'rows', 'blockers', 'prompts', 'produced'] as const
export type ReadModelSection = (typeof READ_MODEL_SECTIONS)[number]

type LastSent = ReadModel['prompts']['lastSent']

/** What a projection knows beyond the reduced state. */
export type ReadModelEvidence = {
  /** The latest `prompt.sent`, which `RunState` does not keep. */
  readonly lastSent?: LastSent
  /** `false` when the state was folded onto a stand-in seed rather than the run's own. */
  readonly seedKnown?: boolean
  /** Whether `run.started` recorded the deadline, so it stands without the seed. */
  readonly deadlineLogged?: boolean
}

/**
 * A stand-in for folding a log whose seed is unknown. Nothing it supplies
 * reaches the model: every field it could decide is in `UNRECORDED_FIELDS`.
 */
const UNKNOWN_SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(1),
  ceiling: percent(100),
  deadline: null,
  concurrency: 1,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

/**
 * The read model of one run log. `seed` is the run's own seed when the caller
 * has it; `null` folds onto a stand-in and reports what that hides.
 */
export function readModelOfLog(lines: readonly string[], seed: RunSeed | null): ReadModel {
  return statusProjectionOfLog(lines, seed).model
}

/** The text status can show account details while existing JSON consumers keep their schema. */
export function statusProjectionOfLog(lines: readonly string[], seed: RunSeed | null): {
  readonly model: ReadModel
  readonly codexAccount: CodexAccountSnapshot | undefined
  readonly poolReadings: Readonly<Record<string, PoolBudgetReading>>
} {
  const state = replayLines(lines, EMPTY_RUN_STATE(seed ?? UNKNOWN_SEED))
  const records = lines.flatMap(recordOf)
  return {
    codexAccount: state.codexAccount,
    poolReadings: state.poolReadings ?? {},
    model: readModelOf(state, {
      lastSent: lastSentOf(records),
      seedKnown: seed !== null,
      deadlineLogged: records.some((record) => (record.kind === 'run.started' && 'deadline' in record) || record.kind === 'run.until_set'),
    }),
  }
}

export function readModelOf(state: RunState, evidence: ReadModelEvidence = {}): ReadModel {
  const unrecorded = unrecordedOf(evidence)
  const known = (field: UnrecordedField) => !unrecorded.includes(field)
  return {
    version: 1,
    unrecorded,
    run: runView(state, known),
    pools: poolsView(state, known),
    window: windowView(state, known),
    rows: queueView(state).map(rowView),
    blockers: blockersView(state),
    prompts: promptsView(state, evidence.lastSent ?? null),
    produced: producedView(state),
  }
}

/** The recap's view of run state, built here so `recap.ts` never reads `RunState` itself. */
export function readModelForRecap(state: RunState) {
  return recapView(state)
}

/**
 * The sections that differ between two models of the same run. Both sides are
 * whole projections, so a patch carries everything a fresh snapshot would.
 */
export function readModelEvents(before: ReadModel, after: ReadModel): ReadModelEvent[] {
  return READ_MODEL_SECTIONS.flatMap((key): ReadModelEvent[] =>
    JSON.stringify(before[key]) === JSON.stringify(after[key])
      ? []
      : [{ op: 'replace', path: `/${key}`, value: after[key] } as ReadModelEvent],
  )
}

export function applyReadModelEvents(model: ReadModel, changes: readonly ReadModelEvent[]): ReadModel {
  return changes.reduce((next, change) => ({ ...next, [change.path.slice(1)]: change.value }), model)
}

/** A snapshot when there is nothing to patch, a patch when something moved, and nothing when nothing did. */
export function streamLineOf(previous: ReadModel | null, next: ReadModel): ReadModelStreamLine | null {
  if (previous === null) return { version: 1, kind: 'snapshot', model: next }
  const changes = readModelEvents(previous, next)
  return changes.length === 0 ? null : { version: 1, kind: 'patch', changes }
}

function unrecordedOf(evidence: ReadModelEvidence): UnrecordedField[] {
  if (evidence.seedKnown !== false) return []
  return UNRECORDED_FIELDS.filter((field) => field !== '/run/deadline' || evidence.deadlineLogged !== true)
}

type LogRecord = Readonly<Record<string, unknown>>

function recordOf(line: string): LogRecord[] {
  if (line.trim() === '') return []
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? [value as LogRecord] : []
  } catch {
    return []
  }
}

function lastSentOf(records: readonly LogRecord[]): LastSent {
  const prompt = records.filter(isPromptSent).at(-1)
  return prompt === undefined ? null : {
    prompt: prompt.prompt,
    to: prompt.to,
    slots: { ...prompt.slots },
    fragments: prompt.fragments === undefined ? null : [...prompt.fragments],
    reroutedAfter: prompt.reroutedAfter ?? null,
  }
}

function isPromptSent(event: LogRecord): event is LogRecord & Extract<Event, { readonly kind: 'prompt.sent' }> {
  if (event.kind !== 'prompt.sent' || !PROMPT_KINDS.some((kind) => kind === event.prompt) || typeof event.to !== 'string') return false
  if (typeof event.slots !== 'object' || event.slots === null || Array.isArray(event.slots)) return false
  if (!Object.values(event.slots).every((slot) => typeof slot === 'string')) return false
  if (event.fragments !== undefined && (!Array.isArray(event.fragments) || !event.fragments.every((part) => typeof part === 'string'))) return false
  return event.reroutedAfter === undefined || typeof event.reroutedAfter === 'number'
}

// Status has today's pool settings and machine zone, but no frozen deadline.
export function statusSeed(config: {
  seeds: { rate: number; ceiling: number }
  pools?: RunSeed['pools']
  taskAgents?: RunSeed['taskAgents']
}, timeZone: string): RunSeed {
  return {
    ...UNKNOWN_SEED, zone: zone(timeZone), rate: costPerPoint(config.seeds.rate), ceiling: claudeWindowCeiling(config.pools, config.seeds.ceiling),
    ...(config.pools && { pools: config.pools }),
    ...(config.taskAgents && { taskAgents: config.taskAgents }),
  }
}

export { ReadModelV3 } from './read-model-schema.js'
export * from './read-model-v3.js'
