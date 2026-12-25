/**
 * `positronic queue list|add|move|hold|release|drop`.
 *
 * A lane's rows live in files, and a run copies each row once. So an edit goes
 * to the file first, which the lane's next run reads, and then to each open run
 * of the lane as the control record it already knows. The file goes first
 * because a run reads its files before its control records: a dropped row
 * cannot come back from a file the run had not read yet.
 *
 * Which runs to tell is worked out from the files as the edit leaves them and
 * from the run logs, not from what this edit changed. A control write can fail
 * after the files change, so the next edit of the row also finishes that one.
 *
 * The row is checked with the queue loader's own rules before anything is written.
 */

import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'

import { livenessWriterOf, queueView } from '@positronic/deciding'
import type { ControlFile, QueueRow } from '@positronic/records'
import { archiveQueueRow, laneRowRefusals, readText, replaceFile, writeQueueRows } from '@positronic/runtime'

import { finishedHandoffs } from '../../daemon/src/handoff-rows.js'
import { broughtWaitRefusals } from '../../daemon/src/inputs.js'
import { completionIds, runReads } from '../../daemon/src/queue-loader.js'
import { readCompletions, readQueueFolder } from './adopt-queues.js'
import { checkDirectoryRow, isHeldRow, pendingLane } from './adopted-row.js'
import { REFUSED, USAGE, WRITTEN, stateDir } from './control.js'
import type { Env, Result } from './control.js'
import { refuseIfFenced } from './cutover-marker.js'
import type { InstallConfig } from './install-config.js'
import { WAIT_MS, homeFor, instanceFor, locksFor, openRuns, readRun, startedWhy, tellRun, waitUntil } from './live-control.js'
import type { LiveDependencies, OpenRun, Verdict } from './live-control.js'

export const queueEditUsage = [
  'usage: positronic queue list [--lane <lane>]',
  '       positronic queue add <row.json | -> [--lane <lane>] [--top | --before <row> | --after <row>]',
  '       positronic queue move <row> --top | --bottom | --before <row> | --after <row>',
  '       positronic queue hold <row> | release <row>',
  '       positronic queue drop <row> [--force]',
  'Each takes --lane <lane> and --folder <instance folder> or --instance <name>.',
  '',
].join('\n')

const PENDING = 'pending'
const ORIGIN = { kind: 'human', via: 'cli' } as const

/** One queue file, its rows as this edit leaves them, and the rows it held when read (`null`: not there yet). */
type LaneFile = { readonly lane: string; readonly path: string; readonly items: readonly unknown[]; readonly read: readonly unknown[] | null }
/** Where a row sits. `lane` is null for a pending row that any lane may take. */
type Place = { readonly file: number; readonly at: number; readonly id: string; readonly lane: string | null; readonly item: unknown }
type Where = { readonly kind: 'top' | 'bottom' } | { readonly kind: 'before' | 'after'; readonly id: string }

type Desk = {
  readonly config: InstallConfig
  readonly env: Env
  readonly now: number
  readonly waitMs: number
  readonly files: readonly LaneFile[]
  readonly unreadable: readonly { readonly lane: string; readonly path: string; readonly why: string }[]
  readonly runs: readonly OpenRun[]
  /** Rows with a done record, and where it is. */
  readonly doneAt: ReadonlyMap<string, string>
}

const idOf = (item: unknown): string =>
  typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string' ? item.name : '(unnamed)'

const places = (files: readonly LaneFile[]): Place[] => files.flatMap((file, index) => file.items.map((item, at) => ({
  file: index, at, id: idOf(item), item, lane: file.lane === PENDING ? pendingLane(item) : file.lane,
})))

/** The rows a run of `lane` reads, in the order it reads them: its own files, then `queue/pending/`. */
const rowsOf = (files: readonly LaneFile[], lane: string | null): Place[] =>
  places(files).filter((place) => place.lane === lane || (files[place.file]!.lane === PENDING && place.lane === null))

const positionOf = (files: readonly LaneFile[], place: Place): string => `${files[place.file]!.path}#${place.at + 1}`

const dailyLanes = (config: InstallConfig): string[] => config.lanes.filter((lane) => lane.weekly === undefined).map((lane) => lane.name)

/** The handoffs among `ids` that have finished. Each finishes the row of its name. */
const handoffsDone = (config: InstallConfig, env: Env, ids: readonly string[]): Promise<ReadonlyMap<string, string>> =>
  finishedHandoffs(join(stateDir(config.name, env, homeFor(env)), 'work', 'handoffs'), new Set(ids))

async function openDesk(config: InstallConfig, dependencies: LiveDependencies, env: Env, name?: string): Promise<Desk> {
  const now = (dependencies.now ?? Date.now)()
  const files: LaneFile[] = []
  const unreadable: { lane: string; path: string; why: string }[] = []
  for (const lane of [...dailyLanes(config), PENDING]) {
    for (const file of await readQueueFolder(config.folder, lane)) {
      if ('unreadable' in file) unreadable.push({ lane, path: file.path, why: file.unreadable })
      else files.push({ lane, path: file.path, items: file.items, read: file.items })
    }
  }
  const done = (await readCompletions(config.folder, [])).filter((entry) => entry.status === 'done').map((entry) => [entry.id, entry.path] as const)
  // A retried drop names a row that no file holds any more.
  const handoffs = await handoffsDone(config, env, [...(name === undefined ? [] : [name]), ...files.flatMap((file) => file.items.flatMap(completionIds))])
  return {
    config, env, now, waitMs: dependencies.waitMs ?? WAIT_MS, files, unreadable,
    runs: await openRuns(config, env), doneAt: new Map([...done, ...handoffs]),
  }
}

/** Validate held rows on request so an edit can check their shape before writing. */
function judge(desk: Desk, files: readonly LaneFile[], lane: string | null, includeHeld = true) {
  const taken = new Set(desk.runs.filter((run) => run.lane === lane).flatMap((run) => [...run.known]))
  const doneAt = new Map([...desk.doneAt].filter(([id]) => !taken.has(id)))
  const context = { folder: desk.config.folder, home: homeFor(desk.env), done: new Set(doneAt.keys()), doneAt, known: new Set<string>(), seen: new Map<string, string>() }
  const rows = new Map<string, QueueRow>(), refused = new Map<string, string>()
  for (const place of rowsOf(files, lane)) {
    const item = includeHeld && isHeldRow(place.item) ? { ...place.item as object, hold: false } : place.item
    const verdict = checkDirectoryRow(item, positionOf(files, place), context)
    if (verdict === null) continue
    if ('why' in verdict) refused.set(verdict.id, verdict.why)
    else rows.set(verdict.row.id, verdict.row)
  }
  return { rows, refused }
}

/** The waiting rows a lane's shares, project list or self-work cap hold back, as a live run of the lane or its next run judges them. */
function overLimits(desk: Desk, files: readonly LaneFile[], lane: string | null, rows: ReadonlyMap<string, QueueRow>): Map<string, string> {
  const rules = desk.config.lanes.find((each) => each.name === lane)
  if (rules === undefined) return new Map()
  const live = desk.runs.filter((run) => run.live && run.lane === lane)
  return new Map((live.length === 0 ? [undefined] : live).flatMap((run) => {
    const candidates = rowsOf(files, lane).flatMap((place) => {
      const row = rows.get(place.id)
      const skipped = row === undefined || isHeldRow(place.item) || (run !== undefined && (run.admitted.has(place.id) || !runReads(place.item, files[place.file]!.path, run)))
      return skipped ? [] : [row]
    })
    return [...laneRowRefusals(candidates, rules, [...run?.admitted.values() ?? []])]
  }))
}

/** Refuse `next` when the loader would refuse the row, or would newly refuse another. Returns the row as a run takes it. */
async function checked(desk: Desk, next: readonly LaneFile[], lane: string | null, id: string, releasing = false): Promise<QueueRow> {
  const before = judge(desk, desk.files, lane, !releasing), after = judge(desk, next, lane, !releasing)
  const why = after.refused.get(id) ?? overLimits(desk, next, lane, after.rows).get(id) ?? [...after.refused].find(([other]) => !before.refused.has(other))?.[1]
  if (why !== undefined) throw new Error(`the run would refuse it: ${why}`)
  const states = desk.runs.filter((run) => run.lane === lane).map((run) => run.state)
  const [dead] = await broughtWaitRefusals([...before.rows.values()], [...after.rows.values()], {
    folder: desk.config.folder, paths: states.flatMap((state) => state.world.paths),
    underway: new Set(states.flatMap((state) => state.running.map((entry) => String(entry.task.id)))),
  })
  if (dead !== undefined) throw new Error(`the run would refuse it: ${dead.row} ${dead.why}`)
  return after.rows.get(id)!
}

function without(files: readonly LaneFile[], place: Place): LaneFile[] {
  return files.map((file, index) => index === place.file ? { ...file, items: file.items.filter((_, at) => at !== place.at) } : file)
}

/** Put `item` into `lane` at `where`. A lane with no file gets `tasks.json`. */
function insert(files: readonly LaneFile[], lane: string, item: unknown, where: Where): LaneFile[] {
  const rows = rowsOf(files, lane)
  const relative = where.kind === 'before' || where.kind === 'after'
  const beside = relative ? rows.find((place) => place.id === where.id) : where.kind === 'bottom' ? rows.at(-1) : rows[0]
  if (relative && beside === undefined) throw new Error(`${where.id} is not in ${lane}`)
  const own = files.findIndex((file) => file.lane === lane)
  if (beside !== undefined && (where.kind !== 'top' || files[beside.file]!.lane !== PENDING)) {
    const at = beside.at + (where.kind === 'after' || where.kind === 'bottom' ? 1 : 0)
    // In the shared pending folder a row names its lane, or every lane would take it.
    const named = files[beside.file]!.lane === PENDING ? { ...item as object, lane } : item
    return files.map((file, index) => index === beside.file ? { ...file, items: file.items.toSpliced(at, 0, named) } : file)
  }
  if (own === -1) return [{ lane, path: `queue/${lane}/tasks.json`, items: [item], read: null }, ...files]
  return files.map((file, index) => index === own ? { ...file, items: [item, ...file.items] } : file)
}

/** Write each changed file, the ones that gain a row first: a crash between two leaves the row twice, never lost. */
async function save(desk: Desk, next: readonly LaneFile[]): Promise<void> {
  const grown = (file: LaneFile): number => file.items.length - (file.read?.length ?? 0)
  for (const file of next.filter((file) => file.items !== file.read).sort((a, b) => grown(b) - grown(a))) {
    await writeQueueRows(join(desk.config.folder, file.path), file.read, file.items)
  }
}

/** The one place `id` sits, or why there is none to act on. */
function find(desk: Desk, id: string, lane: string | undefined, assigning: boolean): Place | undefined {
  const found = places(desk.files).filter((place) => place.id === id && (lane === undefined || place.lane === lane || (assigning && lane !== PENDING && place.lane === null) || (lane === PENDING && desk.files[place.file]!.lane === PENDING)))
  if (found.length > 1) throw new Error(`${id} is in more than one place: ${found.map((place) => positionOf(desk.files, place)).join(', ')}; take one out of its file first`)
  return found[0]
}

function missing(desk: Desk, id: string, lane: string | undefined): never {
  const started = startedWhy(desk.config, desk.runs, id)
  const bad = desk.unreadable[0]
  throw new Error(started ?? `${id} is in no queue file${lane === undefined ? '' : ` of ${lane}`}${bad === undefined ? '' : `; ${bad.path} could not be read: ${bad.why}`}`)
}

const refuseUnread = (desk: Desk, lane: string | null): void => {
  const bad = desk.unreadable.find((file) => file.lane === lane || file.lane === PENDING)
  if (bad !== undefined) throw new Error(`${bad.path}: ${bad.why}`)
}

/** The rows that wait for `id`: by an `after`, or on the marker file it writes. */
function waiters(desk: Desk, id: string): string[] {
  if (desk.doneAt.has(id)) return []
  const waits = (item: unknown): boolean => {
    const list = typeof item === 'object' && item !== null && 'preconditions' in item && Array.isArray(item.preconditions) ? item.preconditions as unknown[] : []
    return list.some((entry) => {
      if (typeof entry !== 'object' || entry === null) return false
      const { tasks, glob } = entry as { tasks?: unknown; glob?: unknown }
      return (Array.isArray(tasks) && tasks.includes(id)) || (typeof glob === 'string' && livenessWriterOf({ kind: 'file-exists', glob }) === id)
    })
  }
  const inRuns = desk.runs.flatMap((run) => queueView(run.state).flatMap((queued) => queued.kind === 'pending' ? [{ id: String(queued.task.id), item: queued.task }] : []))
  return [...new Set([...places(desk.files), ...inRuns].filter((row) => row.id !== id && waits(row.item)).map((row) => row.id))]
}

/** A row an edit has just placed or taken out. `lane` is the one it has now, or had when dropped; null is any lane. */
type Edited = { readonly id: string; readonly lane: string | null; readonly wasUnassigned: boolean }

/** The open runs the edited files give the row to, and those that may hold it and must not start it. */
function runsOf(desk: Desk, next: readonly LaneFile[], { id, lane, wasUnassigned }: Edited): { give: OpenRun[]; clear: OpenRun[] } {
  const give: OpenRun[] = [], clear: OpenRun[] = []
  for (const run of desk.runs.filter((open) => dailyLanes(desk.config).includes(open.lane))) {
    const copy = rowsOf(next, run.lane).find((place) => place.id === id)
    if (copy !== undefined && !runReads(copy.item, next[copy.file]!.path, run)) continue
    if (copy !== undefined && copy.lane === lane) (isHeldRow(copy.item) ? clear : give).push(run)
    // Another lane's run keeps its own row of the same name. One with none may have read this row before it was assigned.
    else if (run.lane === lane || (copy === undefined && (wasUnassigned || run.fromFiles.has(id)))) clear.push(run)
  }
  return { give, clear }
}

const tell = (desk: Desk, run: OpenRun, record: ControlFile): Promise<Verdict> => tellRun(run, record, desk.env, Date.now(), desk.waitMs)

const lineFor = (run: OpenRun, verdict: Verdict): string => verdict.kind === 'applied' ? `${run.run} has it.\n`
  : run.live ? `Sent to ${run.run}, which has not read it yet.\n` : `${run.run} is not running; it reads this if it resumes.\n`

/** Take a row out of each open run. A run that never had it says so, and that is fine. */
async function takeOut(desk: Desk, runs: readonly OpenRun[], id: string, why: string): Promise<string> {
  let said = ''
  for (const run of runs) {
    const verdict = await tell(desk, run, { kind: 'drop', task: id, why, origin: ORIGIN, runId: run.run })
    if (verdict.kind !== 'refused') said += lineFor(run, verdict)
    else if (verdict.why !== 'not-queued') {
      const fresh = await readRun(run)
      throw new Error(`the files are changed, but ${run.run} kept the row: ${startedWhy(desk.config, fresh === null ? [] : [fresh], id) ?? verdict.detail}`)
    }
  }
  return said
}

/** Bring a row the files hold into an open run: the run reads a new one itself, and is sent one it once had. */
async function takeIn(desk: Desk, run: OpenRun, row: QueueRow): Promise<string> {
  if (!run.known.has(row.id)) {
    const read = run.live && await waitUntil(async () => (await readRun(run))?.known.has(row.id) === true || null, desk.waitMs)
    return read ? `${run.run} has it.\n` : `${run.run} reads it from the file${run.live ? '' : ' if it resumes'}.\n`
  }
  const verdict = await tell(desk, run, { kind: 'add', task: row, origin: ORIGIN, runId: run.run, returning: true })
  if (verdict.kind === 'refused' && verdict.why !== 'already-queued') throw new Error(`the files are changed, but ${run.run} refused the row: ${verdict.detail}`)
  return lineFor(run, verdict.kind === 'refused' ? { kind: 'applied' } : verdict)
}

/** Send a relative position so a resumed run can apply it after earlier edits. */
async function reorder(desk: Desk, run: OpenRun, next: readonly LaneFile[], id: string, top: boolean): Promise<string> {
  const rows = rowsOf(next, run.lane).map((place) => place.id)
  const following = rows.slice(rows.indexOf(id) + 1)
  const verdict = await tell(desk, run, { kind: 'move', task: id, following, top, origin: ORIGIN, runId: run.run })
  if (verdict.kind === 'refused') {
    const fresh = await readRun(run)
    throw new Error(`the files are changed, but ${run.run} refused the order: ${startedWhy(desk.config, fresh === null ? [] : [fresh], id) ?? verdict.detail}`)
  }
  return verdict.kind === 'applied' ? `${run.run} has the new order.\n` : lineFor(run, verdict)
}

/**
 * Bring every open run in line with the edited files. `rows` has the row as each lane's run takes it.
 * `place` is null when the row goes last, where a run puts a new row itself.
 */
async function deliver(desk: Desk, next: readonly LaneFile[], edited: Edited, how: {
  readonly why: string; readonly rows?: ReadonlyMap<string, QueueRow>; readonly place?: 'top' | 'files' | null
}): Promise<{ cleared: string; given: string; ordered: string }> {
  const { give, clear } = runsOf(desk, next, edited)
  const cleared = await takeOut(desk, clear, edited.id, how.why)
  let given = '', ordered = ''
  for (const run of give) {
    const row = how.rows?.get(run.lane)
    if (row === undefined) throw new Error(`the files are changed, but there is no row to send to ${run.run}`)
    given += await takeIn(desk, run, row)
    if (how.place != null) ordered += await reorder(desk, run, next, edited.id, how.place === 'top')
  }
  return { cleared, given, ordered }
}

async function add(opened: Desk, text: string, lane: string | undefined, where: Where | null): Promise<string> {
  const lanes = dailyLanes(opened.config)
  const target = lane ?? (lanes.length === 1 ? lanes[0]! : undefined)
  if (target === undefined) throw new Error(`name the lane with --lane: ${lanes.join(', ')}`)
  const parsed = JSON.parse(text) as unknown
  const item = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] as unknown : parsed
  if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error('give one row: a JSON object, or a list that holds one')
  const desk: Desk = { ...opened, doneAt: new Map([...opened.doneAt, ...await handoffsDone(opened.config, opened.env, completionIds(item))]) }
  const id = idOf(item)
  const named = pendingLane(item)
  if (named !== null && named !== target) throw new Error(`${id} names lane ${named}, not ${target}`)
  refuseUnread(desk, target)
  if (await readText(dropPath(desk, id)) !== null) throw new Error(`finish queue drop ${id} before adding it again`)
  const twin = places(desk.files).find((place) => place.id === id)
  if (twin !== undefined) throw new Error(`${id} is already queued at ${positionOf(desk.files, twin)}`)
  const started = startedWhy(desk.config, desk.runs, id)
  if (started !== null) throw new Error(`${started}. Give new work a new name.`)
  const next = insert(desk.files, target, item, where ?? { kind: 'bottom' })
  const row = await checked(desk, next, target, id)
  await save(desk, next)
  const said = `Added ${id} to ${target}.\n`
  if (isHeldRow(item)) return `${said}It is held; positronic queue release ${id} lets it start.\n`
  const { given, ordered } = await deliver(desk, next, { id, lane: target, wasUnassigned: false }, {
    why: `queued on ${target} by positronic queue add`, rows: new Map([[target, row]]), place: where === null ? null : where.kind === 'top' ? 'top' : 'files',
  })
  return said + given + ordered
}

async function move(desk: Desk, place: Place, lane: string | undefined, where: Where): Promise<string> {
  const target = place.lane ?? lane
  if (target === undefined || target === PENDING) throw new Error(`${place.id} is in queue/pending/ and names no lane; name one with --lane`)
  if ('id' in where && where.id === place.id) throw new Error(`${place.id} cannot go beside itself`)
  refuseUnread(desk, target)
  const next = insert(without(desk.files, place), target, place.item, where)
  const row = await checked(desk, next, target, place.id)
  await save(desk, next)
  const { cleared, ordered } = await deliver(desk, next, { id: place.id, lane: target, wasUnassigned: place.lane === null }, {
    why: `moved in ${target} by positronic queue move`, rows: new Map([[target, row]]), place: where.kind === 'top' ? 'top' : 'files',
  })
  const to = 'id' in where ? `${where.kind} ${where.id}` : `to the ${where.kind} of ${target}`
  return `Moved ${place.id} ${to}.\n${isHeldRow(place.item) ? 'It is still held.\n' : ''}${cleared}${ordered}`
}

async function hold(desk: Desk, place: Place, on: boolean): Promise<string> {
  const { id, lane } = place
  const edited = { id, lane, wasUnassigned: lane === null }
  const why = `${on ? 'held' : 'assigned elsewhere before its release'} by positronic queue`
  if (isHeldRow(place.item) && on) return `${id} is already held.\n${(await deliver(desk, desk.files, edited, { why })).cleared}`
  if (!on && !isHeldRow(place.item)) {
    const { give, clear } = runsOf(desk, desk.files, edited)
    if (give.length + clear.length === 0) return `${id} is not held.\n`
  }
  refuseUnread(desk, lane)
  const { hold: _was, ...rest } = place.item as Record<string, unknown>
  void _was
  const item = on ? { ...rest, hold: true } : rest
  const next = desk.files.map((file, index) => index === place.file ? { ...file, items: file.items.with(place.at, item) } : file)
  const rows = new Map<string, QueueRow>()
  if (on) await checked(desk, next, lane, id)
  else for (const target of lane === null ? dailyLanes(desk.config) : [lane]) rows.set(target, await checked(desk, next, target, id, true))
  if (!on && rows.size === 0) throw new Error('there is no daily lane to release this row to')
  await save(desk, next)
  const { cleared, given, ordered } = await deliver(desk, next, edited, { why, rows, place: 'files' })
  if (!on) return `Released ${id}.\n${cleared}${given}${ordered}`
  const behind = waiters(desk, id)
  return `Holding ${id}. It keeps its place, and no run starts it until positronic queue release ${id}.\n`
    + (behind.length === 0 ? '' : `These wait for it: ${behind.join(', ')}\n`) + cleared
}

type PendingDrop = { readonly lane: string | null; readonly source: string; readonly kept: string }

const dropPath = (desk: Desk, id: string): string =>
  join(stateDir(desk.config.name, desk.env, homeFor(desk.env)), 'queue-drops', `${encodeURIComponent(id)}.json`)

/** Tell the runs of a drop, once `files` no longer hold its row. */
async function finishDrop(desk: Desk, files: readonly LaneFile[], id: string, { lane, kept }: PendingDrop, behind: readonly string[]): Promise<string> {
  const { cleared } = await deliver(desk, files, { id, lane, wasUnassigned: lane === null }, { why: 'dropped by positronic queue drop' })
  await rm(dropPath(desk, id), { force: true })
  return `Dropped ${id}. Its row is kept at ${kept}.\n`
    + (behind.length === 0 ? '' : `These still wait for it and cannot start: ${behind.join(', ')}\n`) + cleared
}

async function drop(desk: Desk, place: Place, force: boolean): Promise<string> {
  const { id, lane } = place
  const behind = waiters(desk, id)
  if (!force) {
    if (behind.length > 0) throw new Error(`these wait for ${id} and could never start: ${behind.join(', ')}. Drop or change them first, or give --force`)
    const bad = desk.unreadable[0]
    if (bad !== undefined) throw new Error(`${bad.path} could not be read, so a row in it may wait for ${id}. Repair it, or give --force`)
  }
  const kept = await archiveQueueRow(desk.config.folder, id, place.item)
  // Keep the source lane until every run has received the drop. The queue row
  // itself may already be gone when the caller retries a failed control write.
  const path = dropPath(desk, id)
  const pending = { lane, source: desk.files[place.file]!.lane, kept }
  await mkdir(dirname(path), { recursive: true })
  await replaceFile(path, `${JSON.stringify(pending)}\n`)
  const next = without(desk.files, place)
  await save(desk, next)
  return finishDrop(desk, next, id, pending, behind)
}

function statusOf(desk: Desk, run: OpenRun | undefined, id: string, item: unknown, refused: ReadonlyMap<string, string>): string {
  const queued = run === undefined ? undefined : queueView(run.state).find((entry) => String(entry.task.id) === id)
  if (queued?.kind === 'running') return 'running'
  if (queued?.kind === 'resolved') return `ended (${queued.completion.kind})`
  if (isHeldRow(item)) return 'held'
  const why = refused.get(id)
  if (queued === undefined && why !== undefined) return desk.doneAt.has(id) ? 'done' : `refused: ${why}`
  const gate = run?.state.heldRows?.find((entry) => String(entry.task) === id)
  return gate === undefined ? 'waiting' : `waiting (${gate.why})`
}

/** Each lane's rows, in the order its open run has them, or else its files. */
function list(desk: Desk, only: string | undefined): string {
  const blocks: string[] = []
  for (const lane of [...dailyLanes(desk.config), ...(places(desk.files).some((place) => place.lane === null) ? [null] : [])]) {
    if (only !== undefined && only !== (lane ?? PENDING)) continue
    const run = lane === null ? undefined : desk.runs.find((open) => open.lane === lane && open.live) ?? desk.runs.find((open) => open.lane === lane)
    const inFiles = places(desk.files).filter((place) => place.lane === lane)
    const taken = run === undefined ? [] : queueView(run.state).map((queued) => String(queued.task.id))
    const rows = [...taken.map((id) => ({ id, place: inFiles.find((place) => place.id === id) })),
      ...inFiles.filter((place) => !taken.includes(place.id)).map((place) => ({ id: place.id, place }))]
    const { rows: valid, refused: invalid } = judge(desk, desk.files, lane)
    const refused = new Map([...overLimits(desk, desk.files, lane, valid), ...invalid])
    const head = lane === null ? 'pending, for the first lane that runs' : run === undefined ? lane : `${lane}, ${run.live ? 'running' : 'stopped'} as ${run.run}`
    blocks.push([`${head}:`, ...(rows.length === 0 ? ['  no rows'] : rows.map(({ id, place }, at) =>
      `  ${at + 1}. ${id}  ${statusOf(desk, run, id, place?.item, refused)}  ${place === undefined ? 'only in the run' : positionOf(desk.files, place)}`))].join('\n'))
  }
  const bad = desk.unreadable.map((file) => `could not read ${file.path}: ${file.why}`)
  const weekly = desk.config.lanes.flatMap((lane) => lane.weekly !== undefined && (only ?? lane.name) === lane.name ? [`${lane.name} runs on a weekly schedule; its rows are in ${lane.weekly.queue}`] : [])
  return `${[...blocks, ...bad, ...weekly].join('\n') || 'no lanes'}\n`
}

const OPTIONS = {
  folder: { type: 'string' }, instance: { type: 'string' }, lane: { type: 'string' }, force: { type: 'boolean' },
  top: { type: 'boolean' }, bottom: { type: 'boolean' }, before: { type: 'string' }, after: { type: 'string' },
} as const
/** The options a verb takes beside the three every verb takes. */
const TAKES: Readonly<Record<string, readonly string[]>> = {
  list: [], add: ['top', 'bottom', 'before', 'after'], move: ['top', 'bottom', 'before', 'after'], hold: [], release: [], drop: ['force'],
}
const parse = (args: readonly string[]) => parseArgs({ args: [...args], allowPositionals: true, options: OPTIONS })

function read(args: readonly string[]) {
  const { values, positionals: [verb = '', name, ...extra] } = parse(args)
  const takes = TAKES[verb]
  if (takes === undefined) throw new Error(verb === '' ? 'name a queue command' : `${verb} is not a queue command`)
  if (extra.length > 0 || (name === undefined) !== (verb === 'list')) throw new Error(verb === 'list' ? 'queue list takes no row' : `queue ${verb} takes one ${verb === 'add' ? 'file' : 'row'}`)
  const stray = Object.keys(values).find((key) => !['folder', 'instance', 'lane', ...takes].includes(key))
  if (stray !== undefined) throw new Error(`queue ${verb} takes no --${stray}`)
  const spots: Where[] = [
    ...(values.top ? [{ kind: 'top' } as const] : []), ...(values.bottom ? [{ kind: 'bottom' } as const] : []),
    ...(values.before === undefined ? [] : [{ kind: 'before', id: values.before } as const]),
    ...(values.after === undefined ? [] : [{ kind: 'after', id: values.after } as const]),
  ]
  if (spots.length > 1 || (verb === 'move' && spots.length === 0)) throw new Error('give one of --top, --bottom, --before <row> or --after <row>')
  return { values, verb, name: name ?? '', where: spots[0] ?? null }
}

export type QueueEditDependencies = LiveDependencies & { readonly stdin?: () => Promise<string> }

async function edit(desk: Desk, given: ReturnType<typeof read>, text: string | null): Promise<string> {
  const { verb, name, where, values } = given
  if (verb === 'add') return add(desk, text ?? '', values.lane, where)
  const place = find(desk, name, values.lane, verb === 'move')
  const started = startedWhy(desk.config, desk.runs, name)
  if (started !== null) throw new Error(started)
  if (place === undefined) {
    if (verb === 'drop') {
      const text = await readText(dropPath(desk, name))
      if (text !== null) {
        const pending = JSON.parse(text) as PendingDrop
        if (values.lane === undefined || values.lane === pending.lane || (values.lane === PENDING && pending.source === PENDING)) {
          return finishDrop(desk, desk.files, name, pending, waiters(desk, name))
        }
      }
    }
    return missing(desk, name, values.lane)
  }
  if (verb === 'move') return move(desk, place, values.lane, where!)
  return verb === 'drop' ? drop(desk, place, values.force === true) : hold(desk, place, verb === 'hold')
}

export async function queueEditCommand(args: readonly string[], dependencies: QueueEditDependencies = {}): Promise<Result> {
  const env = dependencies.env ?? process.env
  let given: ReturnType<typeof read>
  try { given = read(args) } catch (error) {
    return { code: USAGE, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n${queueEditUsage}` }
  }
  const { verb, name, values } = given
  try {
    const config = await instanceFor(values, env, dependencies.cwd ?? process.cwd())
    const lane = config.lanes.find((candidate) => candidate.name === values.lane)
    if (values.lane !== undefined && lane === undefined && (values.lane !== PENDING || verb === 'add')) {
      throw new Error(`${config.name} has no lane ${values.lane}; its lanes are ${config.lanes.map((each) => each.name).join(', ')}`)
    }
    if (verb === 'list') return { code: WRITTEN, stdout: list(await openDesk(config, dependencies, env), values.lane), stderr: '' }
    if (lane?.weekly !== undefined) throw new Error(`${lane.name} runs on a weekly schedule; edit its rows in ${lane.weekly.queue}`)
    const text = verb !== 'add' ? null : name === '-' ? await (dependencies.stdin ?? readStdin)() : await readText(name)
    if (verb === 'add' && text === null) throw new Error(`${name} is not there`)
    // One edit at a time: two would each write a whole file, and one would undo the other.
    const taken = await locksFor(config.name, env).acquire({ kind: 'resource', resource: `queue-edit-${config.name}` }, { wait: WAIT_MS })
    if (taken.kind === 'busy') throw new Error('another queue command is still running; try again')
    try {
      await refuseIfFenced(config.name, env, homeFor(env), 'queue')
      return { code: WRITTEN, stdout: await edit(await openDesk(config, dependencies, env, verb === 'add' ? undefined : name), given, text), stderr: '' }
    } finally { await taken.lock.release() }
  } catch (error) {
    return { code: REFUSED, stdout: '', stderr: `queue ${verb}: ${error instanceof Error ? error.message : String(error)}\n` }
  }
}

async function readStdin(): Promise<string> {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) text += String(chunk)
  return text
}
