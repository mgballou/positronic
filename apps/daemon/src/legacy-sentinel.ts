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
 * Read an old-shape record as a sentinel with no checks. Each `produced` entry keeps the fields
 * Positronic's schema knows and is dropped if it still does not fit one of its kinds.
 */
export function fromLegacySentinel(raw: unknown): Sentinel {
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
  const elapsed = record['elapsed_minutes']
  const next = record['next']
  const produced = record['produced'] ?? []
  if (!Array.isArray(produced)) throw new Error('legacy sentinel produced: expected an array')
  return {
    task,
    finished_at: finished,
    elapsed_minutes: typeof elapsed === 'number' && elapsed >= 0 ? elapsed : null,
    status,
    outcome: text('outcome'),
    ...(record['verdict'] === 'PASS' || record['verdict'] === 'FAIL' ? { verdict: record['verdict'] } : {}),
    next: typeof next === 'string' ? next : null,
    produced: produced.flatMap(legacyProduced),
    checks: [],
  }
}

const PRODUCED_FIELDS = ['kind', 'title', 'url', 'path', 'lead', 'shows'] as const

function legacyProduced(entry: unknown): Produced[] {
  if (typeof entry !== 'object' || entry === null) return []
  const kept = Object.fromEntries(PRODUCED_FIELDS.flatMap((field) =>
    field in entry ? [[field, (entry as Record<string, unknown>)[field]]] : []))
  const parsed = ProducedSchema.safeParse(kept)
  return parsed.success ? [parsed.data] : []
}
