import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { readText, replaceFile } from '@positronic/runtime'

/** A disposable index of the log evidence used by the instance view. */
export type RunEvidence = {
  readonly stamp: string
  readonly tail: { readonly ended: boolean; readonly at: number }
  readings?: string[]
  replay?: string[]
}

const CACHE_VERSION = 1
const digest = (runs: object) => createHash('sha256').update(JSON.stringify(runs)).digest('hex')

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLines(value: unknown): value is string[] | undefined {
  return value === undefined || (Array.isArray(value) && value.every(line => typeof line === 'string'))
}

function isEvidence(value: unknown): value is RunEvidence {
  return isObject(value) && typeof value.stamp === 'string' && isObject(value.tail) &&
    typeof value.tail.ended === 'boolean' && Number.isSafeInteger(value.tail.at) &&
    isLines(value.readings) && isLines(value.replay)
}

export class StatusCache {
  readonly runs = new Map<string, RunEvidence>()
  readonly #path: string
  dirty = false

  private constructor(root: string) {
    this.#path = join(root, 'status-cache.json')
  }

  static async load(root: string): Promise<StatusCache> {
    const cache = new StatusCache(root)
    try {
      const text = await readText(cache.#path)
      if (text === null) return cache
      const record: unknown = JSON.parse(text)
      if (isObject(record) && record.version === CACHE_VERSION && isObject(record.runs) &&
        record.digest === digest(record.runs)) {
        for (const [path, entry] of Object.entries(record.runs)) {
          if (isEvidence(entry)) cache.runs.set(path, entry)
        }
      }
    } catch { /* The run logs remain the source of the view. */ }
    return cache
  }

  async save(paths: ReadonlySet<string>): Promise<void> {
    for (const path of this.runs.keys()) {
      if (paths.has(path)) continue
      this.runs.delete(path)
      this.dirty = true
    }
    if (!this.dirty) return
    try {
      const runs = Object.fromEntries(this.runs)
      const record = { version: CACHE_VERSION, runs, digest: digest(runs) }
      await replaceFile(this.#path, JSON.stringify(record) + '\n')
      this.dirty = false
    } catch { /* An unwritable cache cannot keep status from answering. */ }
  }
}
