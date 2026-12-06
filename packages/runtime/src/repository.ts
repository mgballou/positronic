/**
 * One repository layer: every engine record is read and written here, and
 * nowhere else (ADR 0022, proposal 008 recommendation 2).
 *
 * A record's shape comes from its schema in `@positronic/records`, which
 * refuses unknown keys, so a field is kept only where the schema names it. A
 * write is checked against the schema before the file is touched; a read that
 * finds a file it cannot parse, or that fails the schema, raises
 * `RecordUnreadable` and never answers `null`.
 */

import { RecordSchemas } from '@positronic/records'
import { z } from 'zod'

import { RecordRefused, RecordUnreadable } from './errors.js'
import { createFile, readText, replaceFile } from './files.js'

/** One record kind's file operations. */
export type RecordFile<T> = {
  /** The record at `path`, or `null` if no file is there. */
  readonly read: (path: string) => Promise<T | null>
  /** Replace the record at `path` atomically. */
  readonly write: (path: string, record: T) => Promise<void>
  /** Write the record at `path` only if no file is there. `false` if one was. */
  readonly create: (path: string, record: T) => Promise<boolean>
}

/** How this layer writes JSON, in one place: two-space indent, one final newline. */
export const serializeRecord = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`

/** Parse a file's text as one record, or raise `RecordUnreadable`. */
export const parseRecord = <T>(schema: z.ZodType<T>, path: string, raw: string): T => {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new RecordUnreadable(path, 'not JSON')
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new RecordUnreadable(path, z.prettifyError(parsed.error))
  return parsed.data
}

const checked = <T>(schema: z.ZodType<T>, path: string, record: T): string => {
  const parsed = schema.safeParse(record)
  if (!parsed.success) throw new RecordRefused(path, z.prettifyError(parsed.error))
  return serializeRecord(parsed.data)
}

/** The file operations for any record with a strict schema. */
export const recordFile = <T>(schema: z.ZodType<T>): RecordFile<T> => ({
  read: async (path) => {
    const raw = await readText(path)
    return raw === null ? null : parseRecord(schema, path, raw)
  },
  write: async (path, record) => replaceFile(path, checked(schema, path, record)),
  create: async (path, record) => createFile(path, checked(schema, path, record)),
})

export type RecordKind = keyof typeof RecordSchemas
export type RecordOf<K extends RecordKind> = z.output<(typeof RecordSchemas)[K]>

/**
 * The file operations for one engine record kind from `@positronic/records`.
 * `RecordOf<K>` is inferred from `RecordSchemas[K]`, so the cast only tells
 * TypeScript what it cannot narrow across the union of schemas.
 */
export const repository = <K extends RecordKind>(kind: K): RecordFile<RecordOf<K>> =>
  recordFile(RecordSchemas[kind] as unknown as z.ZodType<RecordOf<K>>)
