/**
 * **The one writer of a lane's queue files for `positronic queue`.**
 *
 * A lane's rows sit in `queue/<lane>/*.json`: a list, or an object with a
 * `tasks` list. `queue/pending/` may also hold one bare row per file. An edit
 * replaces one file's rows and keeps the file's own shape and other keys.
 *
 * People and agents write these files too, so an edit names the rows it read.
 * A file that no longer holds them is left alone.
 */

import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { createFile, readText, replaceFile } from './files.js'

/** Where a dropped row goes. No lane reads it, and a finished review's row is filed there too. */
export const QUEUE_ARCHIVE = 'queue/archive'

/** The file changed, or went, after its rows were read. Nothing was written. */
export class QueueFileChanged extends Error {
  constructor(path: string) {
    super(`${path} changed while this ran, so it was left alone; run the command again`)
    this.name = 'QueueFileChanged'
  }
}

type Holder = { readonly tasks: readonly unknown[]; readonly [key: string]: unknown }

const holdsTasks = (value: unknown): value is Holder =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && 'tasks' in value && Array.isArray(value.tasks)

/**
 * Put `next` where `path` held `read`. `read: null` is a file that is not
 * there yet. A pending file that held one bare row becomes a list.
 */
export async function writeQueueRows(path: string, read: readonly unknown[] | null, next: readonly unknown[]): Promise<void> {
  const body = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  if (read === null) {
    await mkdir(dirname(path), { recursive: true })
    if (!await createFile(path, body(next))) throw new QueueFileChanged(path)
    return
  }
  const text = await readText(path)
  let value: unknown
  try {
    value = JSON.parse(text ?? 'null') as unknown
  } catch {
    throw new QueueFileChanged(path)
  }
  // A bare row that carries a `name` is one row even if it also has a `tasks` key, as the reader takes it.
  const oneRow = read.length === 1 && isDeepStrictEqual(value, read[0])
  const rows = oneRow ? read : holdsTasks(value) ? value.tasks : value
  if (!isDeepStrictEqual(rows, read)) throw new QueueFileChanged(path)
  await replaceFile(path, body(!oneRow && holdsTasks(value) ? { ...value, tasks: next } : next))
}

/** Keep a dropped row as `queue/archive/<id>.json`, or `<n>-<id>.json` when that is taken. Returns the path in `folder`. */
export async function archiveQueueRow(folder: string, id: string, row: unknown): Promise<string> {
  await mkdir(join(folder, QUEUE_ARCHIVE), { recursive: true })
  for (let n = 0; ; n += 1) {
    const path = `${QUEUE_ARCHIVE}/${n === 0 ? '' : `${n}-`}${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`
    if (await createFile(join(folder, path), `${JSON.stringify([row], null, 2)}\n`)) return path
  }
}
