import { ProducedSchema } from '../../../packages/records/src/schema.js'
import type { Produced, Sentinel } from '../../../packages/records/src/schema.js'

/**
 * The completion record an adopted instance's agents write to `var/dispatch/done/`, as the old
 * engine's `sentinel.py` shapes it. It has no `checks`, it may carry fields Positronic does not
 * keep (`linear_comment`, `cards`, `first_look`), and its `produced` entries carry fields
 * Positronic's strict schema refuses (`exercised`, `critic`) or lack ones it requires (a report
 * without a `path`). Measured against the 309 records in one instance's archive on 3 December:
 * 161 did not parse as a Positronic sentinel, and 137 of the rest were refused for a missing
 * self-check, so without this reader no adopted row could finish.
 *
 * True for a record in that shape: an object with no `checks` field.
 */
export function isLegacySentinel(raw: unknown): boolean {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) && !('checks' in raw)
}

/**
 * Run log input accepted when a legacy completion record has no `elapsed_minutes`:
 * raw `log.jsonl` text, parsed event records (or JSONL lines), or an object wrapping one.
 */
export type LegacyTimingSource =
  | string
  | readonly unknown[]
  | { readonly events?: readonly unknown[]; readonly runLog?: string | readonly unknown[] }

/**
 * Read an old-shape record as a sentinel with no checks. Each `produced` entry keeps the fields
 * Positronic's schema knows and is dropped if it still does not fit one of its kinds. When the
 * record omits `elapsed_minutes` (or carries an invalid one), fills it from `runRecords` if the
 * task has a single start and end with `end >= start`.
 */
export function fromLegacySentinel(raw: unknown, runRecords?: LegacyTimingSource): Sentinel {
  if (!isLegacySentinel(raw)) throw new Error('legacy sentinel is not an object')
  const record = raw as Record<string, unknown>
  const text = (field: string): string => {
    const value = record[field]
    if (typeof value !== 'string' || value === '') throw new Error(`legacy sentinel ${field}: expected a nonempty string`)
    return value
  }
  const task = text('task')
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(task)) throw new Error(`legacy sentinel task: ${task} is not a task name`)
  const finished = text('finished_at')
  if (Number.isNaN(Date.parse(finished))) throw new Error(`legacy sentinel finished_at: ${finished} is not a time`)
  const status = text('status')
  if (status !== 'done' && status !== 'blocked') throw new Error(`legacy sentinel status: expected done or blocked, got ${status}`)
  const elapsed = validElapsed(record['elapsed_minutes']) ?? elapsedFromRunRecords(task, runRecords)
  const next = record['next']
  const produced = record['produced'] ?? []
  if (!Array.isArray(produced)) throw new Error('legacy sentinel produced: expected an array')
  return {
    task,
    finished_at: finished,
    elapsed_minutes: elapsed,
    status,
    outcome: text('outcome'),
    ...(record['verdict'] === 'PASS' || record['verdict'] === 'FAIL' ? { verdict: record['verdict'] } : {}),
    next: typeof next === 'string' ? next : null,
    produced: produced.flatMap(legacyProduced),
    checks: [],
  }
}

const validElapsed = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? (value === 0 ? 0 : value) : null

const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (trimmed === '') return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)

function parseTimingRecords(source: LegacyTimingSource | undefined): readonly Record<string, unknown>[] {
  if (source === undefined) return []
  if (typeof source === 'string') {
    return source.split(/\r?\n/).flatMap((line) => {
      const parsed = parseJsonObject(line)
      return parsed === null ? [] : [parsed]
    })
  }
  if (isArray(source)) {
    return source.flatMap((entry) => {
      if (typeof entry === 'string') {
        const parsed = parseJsonObject(entry)
        return parsed === null ? [] : [parsed]
      }
      return isRecord(entry) ? [entry] : []
    })
  }
  return parseTimingRecords(source.events ?? source.runLog)
}

function endTimestampForTask(record: Record<string, unknown>, task: string): { readonly matched: boolean; readonly at: number | null } {
  if (record['kind'] === 'sentinel.seen' && record['task'] === task) {
    return { matched: true, at: finiteNumber(record['seenAt']) ?? finiteNumber(record['at']) }
  }
  if (record['kind'] === 'source.emitted' && isRecord(record['event']) && record['event']['kind'] === 'sentinel.seen') {
    const inner = record['event']
    if (isRecord(inner['payload']) && inner['payload']['task'] === task) {
      return { matched: true, at: finiteNumber(inner['at']) ?? finiteNumber(record['at']) }
    }
  }
  return { matched: false, at: null }
}

function elapsedFromRunRecords(task: string, source: LegacyTimingSource | undefined): number | null {
  const starts: Array<number | null> = []
  const ends: Array<number | null> = []
  for (const record of parseTimingRecords(source)) {
    if (record['kind'] === 'task.started' && record['task'] === task) {
      starts.push(finiteNumber(record['at']))
      continue
    }
    const end = endTimestampForTask(record, task)
    if (end.matched) ends.push(end.at)
  }
  if (starts.length !== 1 || ends.length !== 1) return null
  const start = starts[0]!
  const end = ends[0]!
  if (start === null || end === null || end < start) return null
  const rounded = Math.round((end - start) / 600) / 100
  return rounded === 0 ? 0 : rounded
}

const PRODUCED_FIELDS = ['kind', 'title', 'url', 'path', 'lead', 'shows'] as const

function legacyProduced(entry: unknown): Produced[] {
  if (typeof entry !== 'object' || entry === null) return []
  const kept = Object.fromEntries(PRODUCED_FIELDS.flatMap((field) =>
    field in entry ? [[field, (entry as Record<string, unknown>)[field]]] : []))
  const parsed = ProducedSchema.safeParse(kept)
  return parsed.success ? [parsed.data] : []
}
