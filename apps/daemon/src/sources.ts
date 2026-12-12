import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { FILE_REMOVED, globMatches } from '../../../packages/deciding/src/commitment.js'
import type { RunState } from '../../../packages/deciding/src/event.js'
import { sourceId } from '../../../packages/deciding/src/primitives.js'
import type { Instant, JsonValue } from '../../../packages/deciding/src/primitives.js'
import { preconditionsOf } from '../../../packages/deciding/src/queue.js'
import type { Task } from '../../../packages/deciding/src/queue.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { reduce } from '../../../packages/deciding/src/index.js'

const PATH_SOURCE = sourceId('path')

function pathFrom(payload: JsonValue): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const path = (payload as { readonly [key: string]: JsonValue }).path
  return typeof path === 'string' ? path : null
}

async function filesUnder(folder: string): Promise<string[]> {
  const files: string[] = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return []
      throw error
    })
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  await visit(folder)
  return files
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function queuedFileGlobs(state: RunState): string[] {
  const tasks: Task[] = [
    ...state.queue,
    ...state.running.map((entry) => entry.task),
  ]
  return [...new Set(tasks.flatMap((task) => preconditionsOf(task)
    .flatMap((precondition) => precondition.kind === 'file-exists' ? [precondition.glob] : [])))].sort()
}

/** Read marker files for the run's pending file-exists gates and append path changes once. */
export async function readFileSources(
  log: EventLog,
  initial: RunState,
  folder: string | undefined,
  now: Instant,
): Promise<RunState> {
  if (folder === undefined) return initial
  const globs = queuedFileGlobs(initial)
  const prior = await log.events()
  const present = new Set<string>()
  for (const event of prior) {
    if (event.kind !== 'source.emitted' || event.event.source !== PATH_SOURCE) continue
    const path = pathFrom(event.event.payload)
    if (path === null) continue
    if (event.event.kind === FILE_REMOVED) present.delete(path)
    else if (event.event.kind === 'file-appeared') present.add(path)
  }

  const files = await filesUnder(folder)
  const onDisk = new Set(files)
  const matched = new Set(files.filter((path) => globs.some((glob) => globMatches(glob, path))))
  const changes = [
    ...[...matched].filter((path) => !present.has(path)).sort().map((path) => ({ path, kind: 'file-appeared' as const })),
    ...[...present].filter((path) => !onDisk.has(path)).sort().map((path) => ({ path, kind: FILE_REMOVED })),
  ]

  let state = initial
  for (const change of changes) {
    state = reduce(state, await log.append({
      kind: 'source.emitted',
      at: now,
      event: { source: PATH_SOURCE, at: now, kind: change.kind, payload: { path: change.path } },
    }))
  }
  return state
}
