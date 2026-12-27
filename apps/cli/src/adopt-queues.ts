import { readdir, stat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'

import type { Task } from '@positronic/deciding'
import type { QueueRow as TaskRow } from '@positronic/records'
import type { Lane } from './install-config.js'
import { laneRowRefusals, readText } from '@positronic/runtime'

import { checkDirectoryRow, mapAdoptedRow, pendingLane } from './adopted-row.js'

/**
 * Read-only preflight over a legacy instance's directory queues.
 *
 * It reads the queue the way the legacy core does: a lane is a directory under
 * `queue/` that the config names or that holds a `tasks.json`; every `.json`
 * file in it is part of the lane, in filename order; a file is a bare list of
 * rows or an object with a `tasks` list. `queue/pending/` holds go-ahead rows,
 * where a file may also be one row. Completion records are the sentinels under
 * `var/dispatch/done/` and its `archive/`, where a `<digits>-` prefix marks a
 * collision copy of the same task.
 *
 * Adoption keeps the queue folder in place and copies `var/` byte for byte, so
 * a row survives only if this read finds it once, under a stable id, in a lane
 * the adopted config has, with every dependency resolvable. A pending row that
 * names a destination lane must name one the config has. Anything else is a
 * problem, and adoption refuses before it changes anything.
 *
 * This proves the files survive adoption intact and unambiguous. The daemon
 * reads the same files with the same reader (`readQueueFolder`) and starts the
 * rows through herdr: `apps/daemon/test/adopted-queue-loader.test.ts` boots the
 * real daemon over an adopted fixture and shows the start calls, the `after`
 * gate, a file added mid-run and a restart. It does not prove a live adopted
 * night or a real `herdr` (a live run keeps that proof).
 */

export type QueueRow = {
  readonly id: string
  /** The lane folder the row sits in, or `pending`. */
  readonly lane: string
  /**
   * The legacy state the files report: `queued` or `pending` until a completion
   * record says otherwise. It is inventory, not a run state: the daemon's queue
   * loader reads the files itself and keeps its own state in the run log.
   */
  readonly status: string
  /** Task ids from `preconditions` entries of kind `after`, in the order written. */
  readonly after: readonly string[]
  /** The file, relative to the instance folder. */
  readonly path: string
  /** The row's 1-based position in its file. */
  readonly index: number
  readonly brief: string | null
  readonly cwd: string | null
}

export type QueueLane = { readonly name: string; readonly files: readonly string[]; readonly rows: number }

export type CompletionRecord = {
  readonly id: string
  readonly path: string
  readonly status: string
  /** `finished_at` as epoch milliseconds, or null when the record has none that parses. */
  readonly finishedAt: number | null
}

export type QueueInventory = {
  readonly lanes: readonly QueueLane[]
  readonly rows: readonly QueueRow[]
  readonly completions: readonly CompletionRecord[]
  /** Folders under `queue/` that are not lanes; the legacy core does not read them either. */
  readonly skipped: readonly { readonly path: string; readonly files: number }[]
  /** Every reason a row or record would be dropped, duplicated or misrouted. Empty means adoptable. */
  readonly problems: readonly string[]
  /**
   * Each queued row the daemon's queue loader would refuse, with its reason: the same mapping
   * the loader runs (`mapAdoptedRow`). A refusal does not stop adoption; the row is still on
   * disk, and the run logs `queue.rowRefused` for it.
   */
  readonly refusals: readonly { readonly row: QueueRow; readonly why: string }[]
}

const COLLISION_COPY = /^\d+-/
const PENDING = 'pending'

/** Code-point order, the same order Python's `sorted` gives the legacy core. */
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

async function entries(folder: string): Promise<Dirent[] | null> {
  try {
    return (await readdir(folder, { withFileTypes: true })).sort((a, b) => byName(a.name, b.name))
  } catch (thrown: unknown) {
    if (typeof thrown === 'object' && thrown !== null && 'code' in thrown && (thrown.code === 'ENOENT' || thrown.code === 'ENOTDIR')) return null
    throw thrown
  }
}

const jsonFiles = (list: readonly Dirent[]): string[] =>
  list.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).map(entry => entry.name)

async function readJson(root: string, path: string, problems: string[]): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await readText(join(root, path))
  if (text === null) {
    problems.push(`${path}: vanished while reading; fix: let writers finish, then run adoption again`)
    return { ok: false }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    problems.push(`${path}: invalid JSON, so its rows would be dropped; fix: repair the file`)
    return { ok: false }
  }
}

/** A queue file as read: its items, or the reason none could be taken from it. */
export type QueueFile =
  | { readonly path: string; readonly items: readonly unknown[] }
  | { readonly path: string; readonly unreadable: string }

async function readFile(root: string, path: string, pending: boolean): Promise<QueueFile> {
  const text = await readText(join(root, path))
  if (text === null) return { path, unreadable: 'vanished while reading; fix: let writers finish, then run adoption again' }
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    return { path, unreadable: 'invalid JSON, so its rows would be dropped; fix: repair the file' }
  }
  const items = rowsOf(value, pending)
  if (items === null) return { path, unreadable: 'neither a list of rows nor an object with a tasks list, so its rows would be dropped; fix: reshape the file' }
  return { path, items }
}

/** Per daemon session. Each lane replaces its entries so deleted files fall out. */
export type QueueReads = Map<string, Map<string, { version: string; file: QueueFile }>>

/**
 * The files of one lane folder under `queue/` (or of `pending`), in filename
 * order, each with its items or the reason it could not be read. This is the
 * one reader: the inventory below and the daemon's queue loader both use it.
 */
export async function readQueueFolder(root: string, lane: string, cache?: QueueReads): Promise<QueueFile[]> {
  const folder = `queue/${lane}`
  const names = jsonFiles((await entries(join(root, folder))) ?? [])
  const files: QueueFile[] = []
  const next = new Map<string, { version: string; file: QueueFile }>()
  for (const name of names) {
    const path = `${folder}/${name}`
    const info = cache && await stat(join(root, path), { bigint: true }).catch(() => null)
    const version = info && `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`
    const prior = cache?.get(lane)?.get(path)
    const file = prior && prior.version === version ? prior.file : await readFile(root, path, lane === PENDING)
    if (version) next.set(path, { version, file })
    files.push(file)
  }
  cache?.set(lane, next)
  return files
}

/** The rows a file holds, or null when its shape would make the core skip it. */
function rowsOf(value: unknown, pending: boolean): unknown[] | null {
  if (Array.isArray(value)) return value
  const record = object(value)
  if (record === undefined) return null
  if (pending && typeof record['name'] === 'string') return [record]
  return Array.isArray(record['tasks']) ? record['tasks'] : null
}

type DirectoryResult = { id: string; why: string } | { row: TaskRow }

/** Check the whole lane before admitting any one file. Previously admitted rows
 * still occupy their share on the next poll, even if a new file sorts first. */
export function checkLaneFiles(
  folders: readonly { lane: string; files: readonly QueueFile[] }[],
  lane: Lane, folder: string, home: string, doneAt: ReadonlyMap<string, string>,
  admitted: ReadonlyMap<string, Task>, started: readonly string[] = [],
  /** Whether the run may take a row at all. One it never reads counts toward no share. */
  reads: (item: unknown, path: string) => boolean = () => true,
): Map<string, DirectoryResult> {
  const results = new Map<string, DirectoryResult>()
  const known = new Set([...admitted.keys(), ...started])
  // A completion for a task this run holds is its sentinel.
  const done = new Set([...doneAt.keys()].filter(id => !known.has(id)))
  const context = { folder, home, doneAt, done, known, seen: new Map<string, string>() }
  const candidates: TaskRow[] = []
  for (const source of folders) {
    for (const file of source.files) {
      if ('unreadable' in file) continue
      for (const [index, item] of file.items.entries()) {
        const destination = source.lane === PENDING ? pendingLane(item) : null
        if ((destination !== null && destination !== lane.name) || !reads(item, file.path)) continue
        const where = `${file.path}#${index + 1}`
        const result = checkDirectoryRow(item, where, context)
        if (result === null) continue
        if ('row' in result) candidates.push(result.row)
        results.set(where, result)
      }
    }
  }
  const held = laneRowRefusals(candidates, lane, [...admitted.values()])
  for (const [where, result] of results) {
    if ('why' in result) continue
    const why = held.get(result.row.id)
    if (why !== undefined) results.set(where, { id: result.row.id, why: `${where}: ${why}` })
  }
  return results
}

/** What one live run holds of its lane, or why its log could not say. */
export type LiveAdmissions =
  | { readonly lane: string; readonly admitted: ReadonlyMap<string, Task>; readonly started: readonly string[]; readonly reads?: (item: unknown, path: string) => boolean }
  | { readonly lane: string; readonly unreadable: string }

// A pending file can name several lanes. Each run sees its lane before pending,
// and reserves names only for the pending rows addressed to it.
export async function directoryRefusals(
  folder: string, lane: string, path: string, value: unknown, home: string, inQueue: boolean,
  lanes: readonly Lane[] = [],
  history: readonly LiveAdmissions[] = [],
  handoffs: ReadonlyMap<string, string> = new Map(),
): Promise<string[] | null> {
  const items = rowsOf(value, lane === PENDING)
  if (items === null) return null
  const records = inQueue ? await readCompletions(folder, []) : []
  const doneAt = new Map(records.flatMap(entry => entry.status === 'done' ? [[entry.id, entry.path] as const] : []))
  for (const [id, record] of handoffs) doneAt.set(id, record)
  const context = { folder, home, doneAt, done: new Set(doneAt.keys()), known: new Set<string>() }
  const targets = new Set(lane === PENDING ? items.map(pendingLane) : [null])
  const refusals = new Set<string>()
  const configured = !inQueue ? [] : lanes.filter(candidate => lane === PENDING
    ? targets.has(null) || targets.has(candidate.name) : candidate.name === lane)
  if (configured.length > 0) {
    const filesFor = async (name: string) => (await readQueueFolder(folder, name))
      .map(file => file.path === path ? { path, items } : file)
    const pending = await filesFor(PENDING)
    for (const candidate of configured) {
      const sources = [
        { lane: candidate.name, files: await filesFor(candidate.name) },
        { lane: PENDING, files: pending },
      ]
      const live = history.filter(run => run.lane === candidate.name)
      for (const run of live.length === 0 ? [{ lane: candidate.name, admitted: new Map<string, Task>(), started: [] }] : live) {
        // Another lane's bad log does not stop this check; this lane's leaves what its run took unknown.
        if ('unreadable' in run) throw new Error(run.unreadable)
        const results = checkLaneFiles(sources, candidate, folder, home, doneAt, run.admitted, run.started, run.reads)
        for (const [where, result] of results) {
          if (where.startsWith(`${path}#`) && 'why' in result) refusals.add(`queue.rowRefused ${result.id}: ${result.why}`)
        }
      }
    }
    if (lane !== PENDING) return [...refusals]
    for (const candidate of configured) targets.delete(candidate.name)
    targets.delete(null)
    if (targets.size === 0) return [...refusals]
  }
  const earlier = inQueue ? (await readQueueFolder(folder, lane)).filter(file => file.path < path) : []
  const folders = inQueue && lane === PENDING ? await entries(join(folder, 'queue')) : []
  for (const target of targets) {
    const seen = new Map<string, string>()
    const check = (item: unknown, where: string) => checkDirectoryRow(item, where, { ...context, seen })
    if (target !== null && folders?.some(entry => entry.isDirectory() && entry.name === target)) {
      for (const file of await readQueueFolder(folder, target)) {
        if ('items' in file) file.items.forEach((item, index) => check(item, `${file.path}#${index + 1}`))
      }
    }
    for (const file of [...earlier, { path, items }]) {
      if ('unreadable' in file) continue
      for (const [index, item] of file.items.entries()) {
        const destination = lane === PENDING ? pendingLane(item) : null
        if (destination !== null && destination !== target) continue
        const result = check(item, `${file.path}#${index + 1}`)
        if (file.path === path && result !== null && 'why' in result) refusals.add(`queue.rowRefused ${result.id}: ${result.why}`)
      }
    }
  }
  return [...refusals]
}

function dependencies(row: Record<string, unknown>, where: string, problems: string[]): string[] {
  const preconditions = row['preconditions']
  if (preconditions === undefined) return []
  if (!Array.isArray(preconditions)) {
    problems.push(`${where}: preconditions is not a list, so its dependencies would be dropped; fix: make it a list`)
    return []
  }
  const after: string[] = []
  for (const condition of preconditions) {
    const entry = object(condition)
    if (entry === undefined) {
      problems.push(`${where}: a precondition is not an object, so it would be dropped; fix: repair the row`)
      continue
    }
    if (entry['kind'] !== 'after') continue
    const tasks = entry['tasks']
    if (!Array.isArray(tasks) || tasks.some(task => typeof task !== 'string' || task.trim() === '')) {
      problems.push(`${where}: an after precondition has no list of task ids, so it would be dropped; fix: name the tasks`)
      continue
    }
    after.push(...tasks as string[])
  }
  return after
}

async function readRows(root: string, lane: string, folder: string, names: readonly string[], configLanes: readonly string[], problems: string[], raws: Map<QueueRow, unknown>): Promise<QueueRow[]> {
  const rows: QueueRow[] = []
  for (const name of names) {
    const file = await readFile(root, `${folder}/${name}`, lane === PENDING)
    const path = file.path
    if ('unreadable' in file) {
      problems.push(`${path}: ${file.unreadable}`)
      continue
    }
    file.items.forEach((item, at) => {
      const where = `${path}#${at + 1}`
      const row = object(item)
      if (row === undefined) {
        problems.push(`${where}: not an object, so it would be dropped; fix: repair or remove the row`)
        return
      }
      const id = row['name']
      if (typeof id !== 'string' || id.trim() === '') {
        problems.push(`${where}: no name, so it has no stable id and its completion record could not find it; fix: name the row`)
        return
      }
      const declared = row['lane']
      if (lane !== PENDING && declared !== undefined && declared !== lane) {
        problems.push(`${where}: ${id} names lane ${JSON.stringify(declared)} but sits in lane ${lane}, so it would be misrouted; fix: move the row or correct its lane`)
      } else if (lane === PENDING && declared !== undefined && declared !== PENDING && !configLanes.includes(String(declared))) {
        problems.push(`${where}: ${id} names lane ${JSON.stringify(declared)} but the adopted config has no lane ${String(declared)}, so it would be misrouted; fix: add the lane to the config or correct the row's lane`)
      }
      const read: QueueRow = {
        id, lane, status: lane === PENDING ? 'pending' : 'queued',
        after: dependencies(row, `${where} (${id})`, problems), path, index: at + 1,
        brief: typeof row['brief'] === 'string' ? row['brief'] : null,
        cwd: typeof row['cwd'] === 'string' ? row['cwd'] : null,
      }
      raws.set(read, item)
      rows.push(read)
    })
  }
  return rows
}

/** The completion records under `var/dispatch/done/` and its `archive/`, each problem pushed onto `problems`. */
export async function readCompletions(root: string, problems: string[]): Promise<CompletionRecord[]> {
  const records: CompletionRecord[] = []
  for (const folder of ['var/dispatch/done', 'var/dispatch/done/archive']) {
    const list = await entries(join(root, folder))
    if (list === null) continue
    for (const name of jsonFiles(list)) {
      const path = `${folder}/${name}`
      const id = name.slice(0, -'.json'.length).replace(COLLISION_COPY, '')
      const read = await readJson(root, path, problems)
      if (!read.ok) continue
      const record = object(read.value)
      if (record === undefined) {
        problems.push(`${path}: not an object, so the completion of ${id} would be dropped; fix: repair the record`)
        continue
      }
      if (record['task'] !== undefined && record['task'] !== id) {
        problems.push(`${path}: records task ${JSON.stringify(record['task'])} under the file name of ${id}, so the completion would be misrouted; fix: rename the file or correct its task`)
        continue
      }
      const status = record['status']
      if (typeof status !== 'string' || status.trim() === '') {
        problems.push(`${path}: completion for ${id} has no status, so its final state would be unknown; fix: restore the completion status`)
      }
      const finished = typeof record['finished_at'] === 'string' ? Date.parse(record['finished_at']) : Number.NaN
      records.push({ id, path, status: typeof status === 'string' && status.trim() !== '' ? status : 'unknown', finishedAt: Number.isNaN(finished) ? null : finished })
    }
  }
  return records
}

/**
 * Each task's final status. A task the old engine ran again after a stop has a record per run
 * (`<task>.json`, then `<n>-<task>.json` in the archive), and the one that finished last is its
 * state. Two records that disagree and cannot be ordered by `finished_at` (one has none, or both
 * name the same instant) are a conflict, pushed onto `problems`.
 */
function finalCompletions(completions: readonly CompletionRecord[], problems: string[]): Map<string, string> {
  const latest = new Map<string, CompletionRecord>()
  for (const record of completions) {
    const previous = latest.get(record.id)
    if (previous === undefined) {
      latest.set(record.id, record)
      continue
    }
    const ordered = previous.finishedAt !== null && record.finishedAt !== null && previous.finishedAt !== record.finishedAt
    if (previous.status !== record.status && !ordered) {
      problems.push(`${record.path}: completion for ${record.id} has status ${record.status}, which conflicts with another completion record (${previous.status}) and no finish time orders them; fix: reconcile the records`)
      continue
    }
    if (ordered && record.finishedAt! > previous.finishedAt!) latest.set(record.id, record)
  }
  return new Map([...latest].map(([id, record]) => [id, record.status]))
}

/**
 * Inventory every directory-queue row, pending row and completion record under
 * `root`, against the lanes the adopted config will have. Reads only.
 * The result is the same for the same files, whatever the clock or the order
 * the file system lists them in.
 */
export async function inventoryQueues(root: string, configLanes: readonly string[], home?: string): Promise<QueueInventory> {
  const problems: string[] = []
  const raws = new Map<QueueRow, unknown>()
  const folders = (await entries(join(root, 'queue')))?.filter(entry => entry.isDirectory()) ?? []
  const lanes: QueueLane[] = []
  const rows: QueueRow[] = []
  const skipped: { path: string; files: number }[] = []
  let pending: string[] | null = null

  for (const folder of folders) {
    const list = (await entries(join(root, 'queue', folder.name))) ?? []
    const files = jsonFiles(list)
    if (folder.name === PENDING) {
      pending = files
      continue
    }
    const named = configLanes.includes(folder.name)
    // A folder the config does not name is a lane only if it holds a `tasks.json`, as the legacy core reads
    // it; `queue/archive/` and `queue/staged/` hold rows no lane dispatches.
    if (!named && !files.includes('tasks.json')) {
      skipped.push({ path: `queue/${folder.name}`, files: files.length })
      continue
    }
    const laneRows = await readRows(root, folder.name, `queue/${folder.name}`, files, configLanes, problems, raws)
    if (!named && laneRows.length > 0) {
      problems.push(`queue/${folder.name}: holds ${laneRows.length} rows but the adopted config has no lane ${folder.name}, so they would be misrouted; fix: add the lane to the config or move the rows`)
    }
    lanes.push({ name: folder.name, files: files.map(name => `queue/${folder.name}/${name}`), rows: laneRows.length })
    rows.push(...laneRows)
  }
  if (pending !== null) rows.push(...await readRows(root, PENDING, `queue/${PENDING}`, pending, configLanes, problems, raws))

  const completions = await readCompletions(root, problems)
  const done = new Map<string, string>()
  for (const [id, status] of finalCompletions(completions, problems)) done.set(id, status)

  const seen = new Map<string, QueueRow>()
  for (const row of rows) {
    const first = seen.get(row.id)
    if (first === undefined) seen.set(row.id, row)
    else problems.push(`${row.path}#${row.index}: ${row.id} is already queued at ${first.path}#${first.index}, so it would run twice; fix: remove one copy`)
  }
  for (const row of rows) {
    for (const task of row.after) {
      if (!seen.has(task) && !done.has(task)) {
        problems.push(`${row.path}#${row.index}: ${row.id} waits on ${task}, which no row or completion record names, so the dependency would be dropped; fix: queue ${task} or correct the dependency`)
      }
    }
  }

  // Only a row the daemon would try to start: one a completion record does not already close.
  const finished = new Set([...done].flatMap(([id, status]) => status === 'done' ? [id] : []))
  const refusals = home === undefined ? [] : rows.flatMap((row) => {
    if (done.has(row.id)) return []
    const mapped = mapAdoptedRow(raws.get(row), { folder: root, home, done: finished })
    return 'why' in mapped ? [{ row, why: mapped.why }] : []
  })

  return {
    lanes,
    rows: rows.map(row => ({ ...row, status: done.get(row.id) ?? row.status })),
    completions,
    skipped,
    problems,
    refusals,
  }
}

/** One line per lane, row, completion record and skipped folder: what a person reads in `--dry-run`. */
export function formatQueueInventory(inventory: QueueInventory): string {
  const lines = [
    ...inventory.lanes.map(lane => `queue lane ${lane.name}: ${lane.files.length} ${lane.files.length === 1 ? 'file' : 'files'}, ${lane.rows} ${lane.rows === 1 ? 'row' : 'rows'}`),
    ...inventory.rows.map(row => `queue row ${row.id}: lane ${row.lane}, status ${row.status}, after ${row.after.length > 0 ? row.after.join(',') : 'none'}, at ${row.path}#${row.index}`),
    ...inventory.completions.map(record => `completion ${record.id}: status ${record.status}, at ${record.path}`),
    ...inventory.skipped.map(folder => `skipped ${folder.path}: not a lane (${folder.files} .json files)`),
    ...inventory.refusals.map(({ row, why }) => `queue row ${row.id}: the daemon would refuse it at ${row.path}#${row.index}: ${why}`),
  ]
  return lines.map(line => `${line}\n`).join('')
}

/** Refuse adoption, naming every problem, when any row or record would be dropped, duplicated or misrouted. */
export function assertQueuesAdoptable(inventory: QueueInventory): void {
  if (inventory.problems.length === 0) return
  throw new Error(`queue inventory refused: ${inventory.problems.length} ${inventory.problems.length === 1 ? 'problem' : 'problems'}; nothing was changed\n${inventory.problems.join('\n')}`)
}
