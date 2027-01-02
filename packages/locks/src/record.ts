/**
 * The lock record: one JSON file per held lock.
 *
 * `packages/records` holds no record types yet, so the record lives here.
 * When the shared record schema lands it moves there, unchanged.
 */

import { z } from 'zod'

import { LockFormatRefused, LockUnreadable } from './errors.js'

/** The record format. The optional process identity extends existing records. */
export const LOCK_FORMAT = 1

/** What every lock says about its holder. */
const holder = {
  format: z.literal(LOCK_FORMAT),
  /** Drawn fresh for each take. Only a caller with it may release the lock. */
  token: z.uuid(),
  pid: z.int().positive(),
  /** When the holding process started, epoch milliseconds. */
  started: z.int().nonnegative(),
  identity: z.strictObject({
    boot: z.uuid(),
    pidNamespace: z.string().regex(/^pid:\[[0-9]+\]$/),
    ticks: z.string().regex(/^[0-9]+$/),
  }).optional(),
  instance: z.string().min(1),
  acquired: z.int().nonnegative(),
  heartbeat: z.int().nonnegative(),
}

const repo = z.string().min(1)

export const LockRecordSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('repo'), repo, ...holder }),
  z.strictObject({ kind: z.literal('sub'), repo, paths: z.array(z.string().min(1)).min(1), ...holder }),
  z.strictObject({ kind: z.literal('resource'), resource: z.string().min(1), ...holder }),
  /** Held for milliseconds while a repo's locks are read and one is added. */
  z.strictObject({ kind: z.literal('gate'), repo, ...holder }),
  /** Held while a dead holder's file is removed. `of` is the file's name. */
  z.strictObject({ kind: z.literal('takeover'), of: z.string().min(1), ...holder }),
])

export type LockRecord = z.infer<typeof LockRecordSchema>

/** The holder fields alone, which every kind of lock carries. */
export type Holder = Pick<LockRecord, 'token' | 'pid' | 'started' | 'identity' | 'instance' | 'acquired' | 'heartbeat'>

const formatOf = (json: unknown): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)['format']
    : undefined

const describeFormat = (format: unknown): string =>
  format === undefined ? '(none)' : JSON.stringify(format)

/**
 * Read a lock file's text. A file with another `format`, or none, is an
 * older or newer engine's lock and raises `LockFormatRefused`; a file in this
 * format that fails the schema, unknown keys included, raises `LockUnreadable`.
 */
export const parseLock = (path: string, raw: string): LockRecord => {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new LockUnreadable(path, 'not JSON')
  }
  const format = formatOf(json)
  if (format !== LOCK_FORMAT) throw new LockFormatRefused(path, describeFormat(format), LOCK_FORMAT)
  const parsed = LockRecordSchema.safeParse(json)
  if (!parsed.success) throw new LockUnreadable(path, z.prettifyError(parsed.error))
  return parsed.data
}

export const serializeLock = (record: LockRecord): string => `${JSON.stringify(record, null, 2)}\n`
