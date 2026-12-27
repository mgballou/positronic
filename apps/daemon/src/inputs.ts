import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { applyEdit, collectSelfCheck, globMatches, livenessWriterOf, orderWith, queueView, queueWaitRefusals, reduce } from '../../../packages/deciding/src/index.js'
import type { AbsPath, Command, Event, EventId, EventDraft, Instant, JsonValue, Matcher, Origin, PaneId, Precondition, QueueEdit, QueueWaitRefusal, QueuedTask, RunState, Task, TaskPatch, WaitingRow } from '../../../packages/deciding/src/index.js'
import { absPath, agentName, dollars, duration, instant, lockId, mins, paneId, percent, ruleId, runId, sessionId, sourceId, taskId, url } from '../../../packages/deciding/src/index.js'
import { ControlFileSchema } from '../../../packages/records/src/schema.js'
import { SentinelSchema, checkProducedOutput, checkSentinelChecks, fullFlowRequirement } from '../../../packages/records/src/index.js'
import type { ControlFile, QueueRow, Sentinel } from '../../../packages/records/src/schema.js'
import { laneRowRefusals, readText } from '../../../packages/runtime/src/index.js'
import type { Lane } from '../../cli/src/install-config.js'
import { applyAdmissionEvent, queueAdmissions, withAdmissionProject } from './queue-admissions.js'
import { archiveControl } from './foreign-control.js'
import { finishedByHandoff, openHandoff } from './handoff-rows.js'
import { fromLegacySentinel, isLegacySentinel } from './legacy-sentinel.js'
import { addedTo, eventFold } from './event-fold.js'
import type { AddedTo } from './event-fold.js'
import { CLEANUP_OPERATION, pendingCleanups } from './finished-task.js'
import type { SeenSentinel } from './finished-task.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { passes, reviewsBeforeSeen } from './review-rounds.js'
import { sourceReaders } from './sources.js'

/**
 * Why a done sentinel is refused before its outputs are read, or null when it passes.
 * Its checks must pass, and the row's `self-check.json` must hold what
 * `positronic brief check --self-check` holds it to: the brief's goal, intended
 * result and check, with the result reached. A brief with no readable goal has
 * nothing to compare, so only its checks apply.
 */
async function doneSentinelRefusal(taskName: string, task: Task, sentinel: Sentinel): Promise<string | null> {
  const checkProblems = checkSentinelChecks(sentinel, { fullFlow: fullFlowRequirement(task.brief) })
  if (checkProblems.length > 0) return `task self-check did not pass: ${JSON.stringify(checkProblems)}`
  if (task.cwd == null) return 'task is not present in this run or has no working directory'
  let report: string | null
  try {
    report = await readText(join(String(task.cwd), 'self-check.json'))
  } catch (error) {
    return `task self-check.json is unreadable: ${String(error)}`
  }
  const result = collectSelfCheck({ task: taskName, brief: task.brief, report: report ?? undefined })
  if (result.verdict === 'answered' || result.verdict === 'no-goal') return null
  return `task self-check does not match the brief (${result.verdict}): ${result.issues.join(', ')}`
}

/** The run ids `boot` accepts. A control file naming any other id is one no run will ever read. */
export const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/**
 * Move the control files an ended run leaves behind into `archive` under the
 * control folder: the files naming this run, and the files naming a run id no
 * run can have. A file it cannot read or parse stays where it is.
 */
export async function archiveControlFiles(controlDir: string, ended: string): Promise<readonly string[]> {
  const names = await readdir(controlDir).catch((error: unknown) => {
    if (isMissing(error)) return []
    throw error
  })
  const moved: string[] = []
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const path = join(controlDir, name)
    let named: unknown
    try {
      named = (JSON.parse(await readText(path) ?? 'null') as { runId?: unknown } | null)?.runId
    } catch {
      continue
    }
    if (typeof named !== 'string' || (named !== ended && SAFE_RUN_ID.test(named))) continue
    // Once `run.ended` is logged, a sibling reading the same folder may file this one first.
    const filed = await archiveControl(controlDir, named, path)
    if (filed !== null) moved.push(filed)
  }
  return moved
}

const FROM_DROP = { kind: 'source', source: sourceId('control') } as const

export type InputOptions = {
  readonly sources?: ReturnType<typeof sourceReaders>
  readonly laneRules?: Lane
  readonly controlDir: string
  readonly sentinelsDir: string
  /** A second folder of sentinels: the completion records an adopted legacy instance keeps (`var/dispatch/done/`). */
  readonly legacyDoneDir?: string
  /** The instance's handoff records. A finished handoff's sentinel finishes the row it names. */
  readonly handoffsDir?: string
  /** The instance folder whose `queue/<lane>/` takes the review a code sentinel's PR is owed. Absent files none. */
  readonly reviewFolder?: string
  readonly now: Instant
  /**
   * Run for each task this run logged `sentinel.seen` for, every read until it succeeds: the daemon
   * closes the task's pane and files an adopted record (`finishedTaskCleanup`). Success logs
   * `agent.retired`; a failure is logged and changes nothing about the finish.
   */
  readonly afterSeen?: (seen: SeenSentinel) => Promise<void>
  /** Archive a foreign control file only when its run ended or stopped without a live claim. */
  readonly archiveForeignControl?: (run: string, path: string) => Promise<boolean>
}

export type InputResult = {
  readonly state: RunState
  readonly applied: number
  readonly refused: number
}

async function handleForeignControl(
  log: EventLog,
  state: RunState,
  input: ControlFile,
  options: InputOptions,
  path: AbsPath,
): Promise<{ readonly state: RunState; readonly handled: boolean; readonly refused: boolean }> {
  if (input.kind === 'pool-cap-change' && input.runId === null) {
    let claimed: boolean
    try {
      claimed = await claimDeferredPoolCap(options.controlDir, String(path))
    } catch (error) {
      // Unclaimed, it may be another run's to apply, so it stays for the next run and this one goes on.
      return {
        state: await logged(log, state, {
          kind: 'control.rejected', path, detail: `cannot be claimed: ${error instanceof Error ? error.message : String(error)}`,
          at: options.now, origin: FROM_DROP, causedBy: lastEventId(state),
        }),
        handled: true,
        refused: true,
      }
    }
    if (!claimed) return { state, handled: true, refused: false }
  }
  if (input.runId === null || input.runId === state.runId) return { state, handled: false, refused: false }
  if (await options.archiveForeignControl?.(input.runId, String(path))) return { state, handled: true, refused: false }
  return {
    state: await logged(log, state, {
      kind: 'control.foreign', path, fileRunId: runId(input.runId), readingRunId: state.runId!,
      at: options.now, origin: FROM_DROP, causedBy: lastEventId(state),
    }),
    handled: true,
    refused: true,
  }
}

/** The receipts the log holds by path, and the paths already answered. */
const controlsIn = eventFold<Event, {
  /** The last receipt of each path. */
  readonly receipts: Map<string, Extract<Event, { kind: 'control.received' }>>
  /** The path of each receipt. */
  readonly received: Map<EventId, string>
  /** The paths refused, whatever receipt they had. */
  readonly refused: Set<string>
  /** The paths refused, and those whose last receipt an event names as its cause. */
  readonly completed: Set<string>
}>(() => ({ receipts: new Map(), received: new Map(), refused: new Set(), completed: new Set() }), (history, event) => {
  const { receipts, received, refused, completed } = history
  if (event.kind === 'control.received') {
    receipts.set(event.path, event)
    received.set(event.id, event.path)
    if (!refused.has(event.path)) completed.delete(event.path)
  }
  if (event.kind === 'control.rejected' || event.kind === 'control.foreign') {
    refused.add(event.path)
    completed.add(event.path)
  } else if ('causedBy' in event && event.causedBy !== null) {
    const path = received.get(event.causedBy)
    if (path !== undefined && receipts.get(path)?.id === event.causedBy) completed.add(path)
  }
})

function parseControl(raw: string): { readonly input: ControlFile } | { readonly detail: string } {
  let decoded: unknown
  try {
    decoded = JSON.parse(raw) as unknown
  } catch {
    return { detail: 'invalid JSON' }
  }
  const parsed = ControlFileSchema.safeParse(decoded)
  return parsed.success ? { input: parsed.data } : { detail: parsed.error.message }
}

/** Read each control file once, append its receipt before its application, and return the replayable projection. */
export async function applyInputs(
  log: EventLog,
  initial: RunState,
  options: InputOptions,
): Promise<InputResult> {
  let state = initial
  let applied = 0
  let refused = 0
  const priorEvents = await log.events()
  const admissions = queueAdmissions(priorEvents)
  const { receipts, completed } = controlsIn(priorEvents)
  const names = await readdir(options.controlDir).catch((error: unknown) => {
    if (isMissing(error)) return []
    throw error
  })

  let waiting: WaitingAdd[] = []
  const settle = async (): Promise<void> => {
    for (const draft of await planAdds(waiting, options, admissions, state)) await finish(draft)
    waiting = []
  }
  const finish = async (draft: EventDraft): Promise<void> => {
    const event = await log.append(draft)
    applyAdmissionEvent(admissions, event)
    state = reduce(state, event)
    if (event.kind === 'recovery.rejected' || event.kind === 'control.rejected') refused += 1
    else applied += 1
  }

  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const path = absPath(join(options.controlDir, name))
    if (completed.has(path)) continue
    const raw = await readText(path)
    if (raw === null) continue
    const parsed = parseControl(raw)
    if ('detail' in parsed) {
      state = await logged(log, state, {
        kind: 'control.rejected', path, detail: parsed.detail, at: options.now,
        origin: FROM_DROP, causedBy: lastEventId(state),
      })
      refused += 1
      continue
    }

    const { input } = parsed
    const foreign = await handleForeignControl(log, state, input, options, path)
    if (foreign.handled) {
      state = foreign.state
      if (foreign.refused) refused += 1
      continue
    }

    // A command after the waiting adds must see their answers, such as a drop of one of them.
    if (input.kind !== 'add') await settle()
    const received = receipts.get(path) ?? await log.append({
      kind: 'control.received', path, what: inboundKindOf(input), at: options.now,
      origin: FROM_DROP, causedBy: lastEventId(state),
    })
    if (!receipts.has(path)) state = reduce(state, received)
    const proposed = applicationFor(input, state, options.now, received.id)
    if (options.laneRules && proposed?.kind === 'queue.edited' && proposed.edit.kind === 'add' && proposed.outcome.kind === 'applied') {
      waiting.push({ input, path, receipt: received.id, task: proposed.edit.task })
      continue
    }
    if (proposed === null) {
      state = await logged(log, state, receiptRefused(path, options.now, received.id))
      refused += 1
      continue
    }
    const application = await refusingDeadWaits(proposed, state, options.reviewFolder)
    await finish(checkAmendment(application, options.laneRules, admissions, path, received.id))
  }

  await settle()
  return { state: await readExternalInputs(log, state, options), applied, refused }
}

async function readExternalInputs(log: EventLog, state: RunState, options: InputOptions): Promise<RunState> {
  const seen = await readSentinels(log, state, options)
  if (options.reviewFolder === undefined) return seen
  const sources = options.sources ?? sourceReaders([], Date.now)
  return sources.read(log, seen, options.reviewFolder, options.now)
}

type WaitingAdd = { readonly input: ControlFile; readonly path: AbsPath; readonly receipt: EventId; readonly task: Task }

/** A row `positronic queue` took out and puts back is the work the run already counted, unless its project or class changed. */
function returns({ input, task }: WaitingAdd, admissions: ReadonlyMap<string, Task>): boolean {
  const prior = admissions.get(task.id)
  return input.kind === 'add' && input.returning === true && prior !== undefined
    && prior.project === task.project && (prior.selfWork ?? task.selfWork) === task.selfWork
}

/** Plan against the complete committed history. If a selected edit fails a queue
 * check, remove it and solve again before publishing any of the answers. */
async function planAdds(
  waiting: readonly WaitingAdd[], options: InputOptions, admissions: ReadonlyMap<string, Task>, state: RunState,
): Promise<EventDraft[]> {
  if (!options.laneRules || waiting.length === 0) return []
  const first = new Map<string, WaitingAdd>()
  for (const add of waiting) if (!first.has(add.task.id)) first.set(add.task.id, add)
  const rejected = new Map<string, EventDraft>()
  for (;;) {
    const candidates = [...first.values()].filter(add => !rejected.has(add.task.id) && !returns(add, admissions))
    const held = laneRowRefusals(candidates.map(add => add.task), options.laneRules, [...admissions.values()])
    const answers: EventDraft[] = []
    let projected = state
    for (const add of waiting) {
      const { input, task, path, receipt } = add
      const failed = rejected.get(task.id)
      if (failed && first.get(task.id) === add) {
        answers.push(failed)
        continue
      }
      const why = failed ? 'earlier add of this ID failed in this batch' : held.get(task.id)
      if (why !== undefined) {
        answers.push({ kind: 'control.rejected', path, detail: `${task.id}: ${why}`, causedBy: receipt, at: options.now, origin: FROM_DROP })
        continue
      }
      const draft = await refusingDeadWaits(applicationFor(input, projected, options.now, receipt)!, projected, options.reviewFolder)
      if (draft.kind === 'queue.edited' && draft.outcome.kind === 'applied') {
        projected = { ...projected, queue: [...projected.queue, task] }
      } else if (first.get(task.id) === add) {
        rejected.set(task.id, draft)
        break
      }
      answers.push(draft)
    }
    if (answers.length === waiting.length) return answers
  }
}

/** Only a single applied amendment can replace an admission, keeping its other fields. */
function checkAmendment(
  event: EventDraft, lane: Lane | undefined, admissions: ReadonlyMap<string, Task>, path: AbsPath, causedBy: EventId,
): EventDraft {
  if (!lane || event.kind !== 'queue.edited' || event.outcome.kind !== 'applied') return event
  const { edit } = event
  if (edit.kind !== 'amend' || edit.patch.project === undefined) return event
  const current = admissions.get(edit.task)
  if (current && (current.project ?? null) === edit.patch.project) return event
  const why = current === undefined ? 'cannot verify the original admission'
    : laneRowRefusals([withAdmissionProject(current, edit.patch.project)], lane,
      [...admissions.values()].filter(row => row.id !== edit.task)).get(edit.task)
  return why === undefined ? event : {
    kind: 'control.rejected', path, detail: `${edit.task}: ${why}`, at: event.at, origin: FROM_DROP, causedBy,
  }
}

/** Claim a cap change that names no run by moving it. False when another run claimed it; throws while it is still in place. */
export async function claimDeferredPoolCap(controlDir: string, path: string): Promise<boolean> {
  return await archiveControl(controlDir, 'deferred-pool-cap', path) !== null
}

/** The liveness-marker waits among `rows` already met: by a path the run has heard of, or a file in the instance folder. */
async function presentMarkers(folder: string | undefined, rows: readonly WaitingRow[], paths: readonly string[]): Promise<ReadonlySet<string>> {
  const present = new Set<string>()
  for (const precondition of rows.flatMap((row) => row.preconditions ?? [])) {
    if (precondition.kind !== 'file-exists' || livenessWriterOf(precondition) === null) continue
    const { glob } = precondition
    if (paths.some((path) => globMatches(glob, path))) present.add(glob)
    else if (folder !== undefined && await stat(join(folder, glob)).then((found) => found.isFile(), () => false)) present.add(glob)
  }
  return present
}

/**
 * The waits that can never clear which the rows of `next` have and those of `now`
 * have not: a change answers only for the waits it brings, so a queue already
 * stuck still takes an unrelated edit.
 */
export async function broughtWaitRefusals(
  now: readonly WaitingRow[],
  next: readonly WaitingRow[],
  run: { readonly folder: string | undefined; readonly paths: readonly string[]; readonly underway: ReadonlySet<string> },
): Promise<readonly QueueWaitRefusal[]> {
  const at = { underway: run.underway, present: await presentMarkers(run.folder, [...now, ...next], run.paths) }
  const key = (refusal: QueueWaitRefusal): string => `${refusal.row}\n${refusal.waitsOn}`
  const had = new Set(queueWaitRefusals(now, at).map(key))
  return queueWaitRefusals(next, at).filter((refusal) => !had.has(key(refusal)))
}

/** An `add` or `amend` that would leave a row unable ever to start is logged as rejected, naming the row and why. */
async function refusingDeadWaits(draft: EventDraft, state: RunState, folder: string | undefined): Promise<EventDraft> {
  if (draft.kind !== 'queue.edited' || draft.outcome.kind !== 'applied') return draft
  const { edit } = draft
  if (edit.kind !== 'add' && edit.kind !== 'amend') return draft
  const view = queueView(state)
  const outcome = applyEdit(view, edit)
  if (outcome.kind !== 'applied') return draft
  const waiting = (queue: readonly QueuedTask[]): readonly Task[] =>
    queue.flatMap((queued) => queued.kind === 'pending' && !state.started.includes(queued.task.id) ? [queued.task] : [])
  const underway = new Set([
    ...state.running.map((entry) => String(entry.task.id)),
    ...view.flatMap((queued) => queued.kind !== 'resolved' && state.started.includes(queued.task.id) ? [String(queued.task.id)] : []),
  ])
  const brought = await broughtWaitRefusals(waiting(view), waiting(outcome.queue), { folder, paths: state.world.paths, underway })
  const edited = String(edit.kind === 'add' ? edit.task.id : edit.task)
  const refusal = brought.find((candidate) => candidate.row === edited) ?? brought[0]
  if (refusal === undefined) return draft
  return { ...draft, outcome: { kind: 'rejected', why: 'wait-never-clears', detail: `${refusal.row}: ${refusal.why}` } }
}

/** a recap receipt answers no recap request this run sent, so it is refused once. */
const receiptRefused = (path: AbsPath, at: Instant, causedBy: EventId): EventDraft => ({
  kind: 'control.rejected', path, detail: 'a recap receipt answers no recap request this run sent',
  at, origin: FROM_DROP, causedBy,
})

/** Append one event and fold it into the state the next file is read against. */
async function logged(log: EventLog, state: RunState, draft: EventDraft): Promise<RunState> {
  return reduce(state, await log.append(draft))
}

/**
 * Parse a sentinel for `taskName`. An adopted row's agent writes the old engine's record (no
 * `checks`) to the adopted done folder; that one is read as `legacy`. Throws when it does not parse
 * or names another task.
 */
function parseSentinel(json: unknown, taskName: string, inLegacyDir: boolean): { sentinel: Sentinel; legacy: boolean } {
  const legacy = inLegacyDir && isLegacySentinel(json)
  let sentinel: Sentinel
  if (legacy) sentinel = fromLegacySentinel(json)
  else {
    const parsed = SentinelSchema.safeParse(json)
    if (!parsed.success) throw new Error(parsed.error.message)
    sentinel = parsed.data
  }
  if (sentinel.task !== taskName) throw new Error(`sentinel names ${sentinel.task}, expected ${taskName}`)
  return { sentinel, legacy }
}

type SentinelOptions = Pick<InputOptions, 'sentinelsDir' | 'legacyDoneDir' | 'handoffsDir' | 'reviewFolder' | 'now' | 'afterSeen'>

/** Whether a finished handoff has the row `task`, by the record in this instance's handoffs. */
const handedOff = async (task: string, options: SentinelOptions): Promise<boolean> =>
  options.handoffsDir !== undefined && await finishedByHandoff(options.handoffsDir, task)

/**
 * What lets the run read the sentinel `dir` holds for `task`: `handoff` for a
 * row a finished handoff has that is not running here, or the row's first start,
 * which the sentinel must be newer than. Null when it reads none.
 */
async function sentinelSince(state: RunState, task: Task, dir: string, options: SentinelOptions): Promise<Instant | 'handoff' | null> {
  const running = state.running.find((entry) => entry.task.id === task.id)
  if (running === undefined && dir === options.sentinelsDir && options.handoffsDir !== undefined) {
    if (await handedOff(String(task.id), options)) return 'handoff'
    // A finish between its two writes: the next tick reads it.
    if (await openHandoff(options.handoffsDir, String(task.id))) return null
  }
  return firstStartOf(state, task, running?.since)
}

function firstStartOf(state: RunState, task: Task, since: Instant | undefined): Instant | null {
  if (!state.started.includes(task.id)) return null
  return state.firstStarts?.find((entry) => entry.task === task.id)?.at ?? since ?? null
}

async function readFreshSentinel(path: string, task: string, since: Instant | 'handoff', inLegacyDir: boolean) {
  if (since !== 'handoff' && (await stat(path)).mtimeMs <= since) return null
  const raw = await readText(path)
  return raw === null ? null : parseSentinel(JSON.parse(raw) as unknown, task, inLegacyDir)
}

async function validateDone(task: Task, sentinel: Sentinel): Promise<void> {
  const refusal = await doneSentinelRefusal(String(task.id), task, sentinel)
  if (refusal !== null) throw new Error(refusal)
  await verifyOutputs(String(task.cwd), sentinel)
}

/** Check a running sibling's completion without filing reviews, logging events or retiring its pane. */
export async function siblingFinished(state: RunState, running: RunState['running'][number], sentinelsDir: string, done: string): Promise<boolean> {
  const name = String(running.task.id)
  const since = firstStartOf(state, running.task, running.since)
  if (since === null) return false
  try {
    // Match the owner's directory-entry precedence, even if the entry is a dangling link.
    const canonical = join(sentinelsDir, `${name}.json`)
    const hasCanonical = await lstat(canonical).then(() => true, (error: unknown) => {
      if (!isMissing(error)) throw error
      return false
    })
    const record = hasCanonical
      ? await readFreshSentinel(canonical, name, since, false)
      : await readFreshSentinel(join(done, `${name}.json`), name, since, true)
    if (record === null) return false
    if (record.legacy) return true
    if (record.sentinel.status === 'blocked') return false
    await validateDone(running.task, record.sentinel)
    return true
  } catch {
    // An absent or unreadable record leaves the seat to the pane probe.
    return false
  }
}

async function sentinelSources(options: SentinelOptions): Promise<Map<string, string>> {
  // A file in the run's own sentinels folder wins over a same-named legacy record.
  const sources = new Map<string, string>()
  for (const dir of [options.sentinelsDir, ...(options.legacyDoneDir === undefined ? [] : [options.legacyDoneDir])]) {
    const listed = await readdir(dir).catch((error: unknown) => {
      if (isMissing(error)) return []
      throw error
    })
    for (const entry of listed) if (!sources.has(entry)) sources.set(entry, dir)
  }
  return sources
}

/** The tasks whose sentinel the log has seen, and the sentinel faults it has raised. */
const sentinelsIn = eventFold<Event, { readonly seen: Set<string>; readonly raised: Set<string>; readonly blocked: Set<string> }>(
  () => ({ seen: new Set(), raised: new Set(), blocked: new Set() }),
  (history, event) => {
    if (event.kind === 'sentinel.seen') history.seen.add(String(event.task))
    if (event.kind !== 'fault.raised') return
    if (event.fault.kind === 'sentinel-unreadable') history.raised.add(`${event.fault.task}:${event.fault.detail}`)
    if (event.fault.kind === 'agent-blocked') history.blocked.add(event.fault.agent)
  },
)

/**
 * Fold every readable, checked sentinel this run has not seen yet, then clean up after every task
 * seen and not yet retired (`cleanUpFinished`). The pane observer calls it too.
 */
export async function readSentinels(log: EventLog, initial: RunState, options: SentinelOptions): Promise<RunState> {
  let state = initial
  const prior = await log.events()
  const appended: Event[] = []
  const history = sentinelsIn(prior)
  const seen = addedTo(history.seen), raised = addedTo(history.raised), blocked = addedTo(history.blocked)
  const sources = await sentinelSources(options)
  for (const name of [...sources.keys()].filter((entry) => entry.endsWith('.json')).sort()) {
    const taskName = basename(name, '.json')
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(taskName)) continue
    if (seen.has(taskName)) continue
    const task = state.queue.find((candidate) => candidate.id === taskName) ??
      state.running.find((candidate) => candidate.task.id === taskName)?.task
    if (task === undefined) continue
    const firstStart = await sentinelSince(state, task, sources.get(name)!, options)
    if (firstStart === null) continue
    const path = join(sources.get(name)!, name)
    let sentinel: Sentinel
    let legacy: boolean
    try {
      const record = await readFreshSentinel(path, taskName, firstStart, sources.get(name) === options.legacyDoneDir)
      if (record === null) continue
      ;({ sentinel, legacy } = record)
    } catch (error) {
      state = await raiseSentinelFault(log, state, taskName, error, options.now, raised)
      continue
    }

    // An adopted row's `blocked` record ends the task, as the old engine took it, and the run goes on
    // (one such record held a whole run in `escalating`). A Positronic sentinel's
    // `blocked` still asks for help.
    if (sentinel.status === 'blocked' && !legacy) {
      state = await raiseBlockedSentinel(log, state, taskName, sentinel, options.now, blocked)
      continue
    }
    // The old engine asked for no checks and no self-check, and its outputs live outside the row's folder.
    // So it is with a handoff, which works in its own worktree.
    const unchecked = legacy || firstStart === 'handoff'
    if (!unchecked) try {
      await validateDone(task, sentinel)
      await reviewsBeforeSeen({ folder: options.reviewFolder, state, task, sentinel, events: prior, now: options.now })
    } catch (error) {
      state = await raiseSentinelFault(log, state, taskName, error, options.now, raised)
      continue
    }

    const event = await log.append({
      kind: 'sentinel.seen',
      at: options.now,
      task: task.id,
      seenAt: options.now,
      outcome: sentinel.outcome,
      ...(sentinel.verdict === undefined ? {} : { verdict: passes(sentinel.verdict) ? 'PASS' as const : 'FAIL' as const }),
      next: sentinel.next,
      produced: sentinel.produced,
      ...(sentinel.status === 'blocked' ? { status: 'blocked' as const } : {}),
    })
    state = reduce(state, event)
    seen.add(taskName)
    appended.push(event)
  }
  return cleanUpFinished(log, state, options, appended.length === 0 ? prior : [...prior, ...appended])
}

/**
 * Run `afterSeen` for every task this run has seen finish and not yet retired: the ones this pass
 * logged, and any a crash or a failed cleanup left behind. Each success logs `agent.retired`, which
 * takes the task off the list. A failure is logged when its message differs from the last one
 * logged for the task, and the next pass tries again.
 */
async function cleanUpFinished(log: EventLog, initial: RunState, options: SentinelOptions, events: readonly Event[]): Promise<RunState> {
  if (options.afterSeen === undefined) return initial
  let state = initial
  for (const pending of pendingCleanups(events)) {
    let message: string | undefined
    try {
      // A row the run gave up and a handoff then finished: the run holds no pane, and the name is the handoff's.
      if (pending.pane !== undefined || !await handedOff(pending.task, options)) {
        await options.afterSeen(await seenFor(options, pending.task, pending.pane))
      }
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    if (message === undefined) {
      state = await logged(log, state, { at: options.now, kind: 'agent.retired', task: taskId(pending.task), agent: agentName(pending.task) })
      continue
    }
    if (message === pending.lastFailure) continue
    state = await logged(log, state, {
      at: options.now, kind: 'daemon.fault_observed', operation: CLEANUP_OPERATION, task: taskId(pending.task), message,
    })
  }
  return state
}

/**
 * What a finished task's cleanup touches, read again each pass. The adopted record is still to file
 * while `<legacyDoneDir>/<task>.json` is there in the old engine's shape and no same-named sentinel
 * in the run's own folder took its place, as `readSentinels` chose when it read it.
 */
async function seenFor(options: SentinelOptions, task: string, pane: PaneId | undefined): Promise<SeenSentinel> {
  const own = join(options.sentinelsDir, `${task}.json`)
  if (options.legacyDoneDir === undefined || await readText(own) !== null) return { task, pane, path: own, legacy: false }
  const path = join(options.legacyDoneDir, `${task}.json`)
  const raw = await readText(path)
  if (raw === null) return { task, pane, path, legacy: false }
  let json: unknown
  try {
    json = JSON.parse(raw) as unknown
  } catch {
    return { task, pane, path, legacy: false }
  }
  return { task, pane, path, legacy: isLegacySentinel(json) }
}

async function raiseBlockedSentinel(
  log: EventLog,
  state: RunState,
  taskName: string,
  sentinel: Sentinel,
  at: Instant,
  blocked: AddedTo<string>,
): Promise<RunState> {
  if (blocked.has(taskName)) return state
  const event = await log.append({
    kind: 'fault.raised',
    at,
    fault: {
      kind: 'agent-blocked',
      agent: taskName,
      detail: 'The task wrote a blocked sentinel.',
      dialog: sentinel.outcome,
    },
  })
  blocked.add(taskName)
  return reduce(state, event)
}

async function verifyOutputs(root: string, sentinel: Sentinel): Promise<void> {
  const problems = checkProducedOutput(await filesUnder(root), sentinel)
  if (problems.length > 0) throw new Error(`declared outputs did not match files in ${root}: ${JSON.stringify(problems)}`)

  // Only inspect names found by the walk, which skips symlinks.
  for (const { path } of sentinel.produced) {
    const file = await lstat(join(root, path))
    if (!file.isFile() || file.size === 0) throw new Error(`Expected a nonempty output file: ${path}`)
  }
}

async function filesUnder(root: string): Promise<string[]> {
  const absoluteRoot = resolve(root)
  const files: string[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push(relative(absoluteRoot, path))
    }
  }
  await visit(absoluteRoot)
  return files.sort()
}

async function raiseSentinelFault(
  log: EventLog,
  state: RunState,
  taskName: string,
  thrown: unknown,
  at: Instant,
  raised: AddedTo<string>,
): Promise<RunState> {
  const detail = thrown instanceof Error ? thrown.message : String(thrown)
  const key = `${taskName}:${detail}`
  if (raised.has(key)) return state
  const event = await log.append({
    kind: 'fault.raised',
    at,
    fault: { kind: 'sentinel-unreadable', task: taskId(taskName), detail },
  })
  raised.add(key)
  return reduce(state, event)
}

function applicationFor(
  input: ControlFile,
  state: RunState,
  at: Instant,
  causedBy: EventId,
): EventDraft | null {
  if (input.kind === 'move') {
    const queue = queueView(state)
    const id = taskId(input.task)
    const row = queue.find(({ task }) => task.id === id)
    const waiting = new Set(queue.flatMap((entry) =>
      entry.kind === 'pending' && !state.started.includes(entry.task.id) ? [String(entry.task.id)] : []))
    const origin = originFrom(input.origin)
    const order = orderWith(queue.map(({ task }) => String(task.id)), waiting, input.task, input.following, input.top).map(taskId)
    const edit = { kind: 'reorder', order, origin } as const
    const why = row === undefined ? 'not-queued' : row.kind === 'resolved' ? 'already-resolved'
      : waiting.has(input.task) ? null : 'already-running'
    const outcome = why === null ? applyEdit(queue, edit) : { kind: 'rejected', why, detail: input.task } as const
    return { kind: 'queue.edited', edit, outcome, at, origin, causedBy }
  }
  if (input.kind === 'add' || input.kind === 'amend' || input.kind === 'drop' || input.kind === 'reorder') {
    const edit = queueEditFrom(input)
    const outcome = applyEdit(queueView(state), edit)
    return { kind: 'queue.edited', edit, outcome, at, origin: edit.origin, causedBy }
  }

  if (input.kind === 'control') {
    const origin = originFrom(input.origin)
    switch (input.verb) {
      case 'stop':
        return { kind: 'run.stopped', at, origin, causedBy }
      case 'ground':
        return { kind: 'run.grounded', at, origin, causedBy }
      case 'unground':
        return { kind: 'run.ungrounded', at, origin, causedBy }
      case 'override-week':
        return {
          kind: 'week.override_set', on: true, at, origin, causedBy,
          ...(input.pct === undefined ? {} : { pct: percent(input.pct) }),
        }
      case 'restore-week-cap':
        return { kind: 'week.override_set', on: false, at, origin, causedBy }
      default: {
        const never: never = input.verb
        return never
      }
    }
  }

  if (input.kind === 'run-until') {
    return { kind: 'run.until_set', until: instant(Date.parse(input.until)), at, origin: originFrom(input.origin), causedBy }
  }

  if (input.kind === 'pool-cap-change') {
    return {
      kind: 'pool.cap_changed', at, origin: originFrom(input.origin), causedBy,
      pool: input.change.pool, lane: input.change.lane ?? null,
      previous: input.change.previous, next: input.change.next,
    }
  }

  if (input.kind === 'recovery') {
    if (input.outcome.kind === 'stuck') {
      return {
        kind: 'recovery.stuck', why: input.answers, needsHim: true, at,
        origin: FROM_DROP, causedBy,
      }
    }
    return {
      kind: 'recovery.accepted', commands: input.outcome.commands.map(commandFrom),
      what: input.answers, answers: input.promptId, at, origin: FROM_DROP, causedBy,
    }
  }

  // only a receipt is left. It answers the `build-recap` this run put, for the
  // recap this run wrote; any other receipt answers nothing and `applyInputs`
  // logs it `control.rejected` once.
  return receiptApplication(input, state, at, causedBy)
}

/**
 * The `recap.published` that a receipt for this run's own recap becomes, or null
 * when the run never asked for one or the receipt names another recap. The
 * control file stores only whether the recap was published, so the local path
 * is the one the daemon logged when it wrote the page, and a published receipt
 * carries that page's file URL for want of a link.
 */
function receiptApplication(
  input: Extract<ControlFile, { readonly kind: 'receipt' }>,
  state: RunState,
  at: Instant,
  causedBy: EventId,
): EventDraft | null {
  const { recap } = state
  if (state.asked['build-recap'] === undefined || recap === null || recap.kind !== input.recap) return null
  const { localPath } = recap
  if (localPath === undefined) return null
  return {
    kind: 'recap.published', recap: recap.kind, at, origin: FROM_DROP, causedBy,
    receipt: input.receipt.kind === 'published'
      ? { kind: 'published', url: url(pathToFileURL(localPath).href), localPath, at }
      : { kind: 'local-only', localPath, why: 'The agent kept the recap local.' },
  }
}

type RecoveryCommand = Extract<ControlFile, { readonly kind: 'recovery' }>['outcome']['commands'][number]

function commandFrom(command: RecoveryCommand): Command {
  switch (command.kind) {
    case 'start-task':
      return {
        kind: command.kind, task: taskId(command.task),
        ...(command.pool === undefined ? {} : { pool: command.pool }),
        ...(command.chainIndex === undefined ? {} : { chainIndex: command.chainIndex }),
        ...(command.waitedSeconds === undefined ? {} : { waitedSeconds: command.waitedSeconds }),
        ...(command.routing === undefined ? {} : {
          routing: command.routing as NonNullable<Extract<Command, { readonly kind: 'start-task' }>['routing']>,
        }),
      }
    case 'adopt':
      return { kind: command.kind, task: taskId(command.task), pane: paneId(command.pane) }
    case 'nudge':
      return { kind: command.kind, task: taskId(command.task), attempt: command.attempt }
    case 'abandon':
      return {
        kind: command.kind, task: taskId(command.task),
        why: command.why as Extract<Command, { readonly kind: 'abandon' }>['why'],
      }
    case 'wake':
      return { kind: command.kind, prompt: command.prompt as Extract<Command, { readonly kind: 'wake' }>['prompt'] }
    case 'continue':
      return { kind: command.kind, task: taskId(command.task), pane: paneId(command.pane) }
    case 'hold-until':
      return {
        kind: command.kind, at: (typeof command.at === 'number' ? command.at : Date.parse(command.at)) as Instant,
        why: command.why as Extract<Command, { readonly kind: 'hold-until' }>['why'],
      }
    case 'requeue':
      return { kind: command.kind, tasks: command.tasks.map(taskId) }
    case 'publish':
      return { kind: command.kind, recap: command.recap }
    default: {
      const never: never = command
      return never
    }
  }
}

const lastEventId = (state: RunState): EventId | null => state.recent.at(-1)?.id ?? null

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function inboundKindOf(input: ControlFile): 'recovery' | 'queue-edit' | 'receipt' | 'control' | 'pool-cap-change' | 'run-until' {
  if (input.kind === 'add' || input.kind === 'amend' || input.kind === 'drop' || input.kind === 'reorder' || input.kind === 'move') {
    return 'queue-edit'
  }
  return input.kind
}

function queueEditFrom(input: Extract<ControlFile, { readonly kind: 'add' | 'amend' | 'drop' | 'reorder' }>): QueueEdit {
  const origin = originFrom(input.origin)
  switch (input.kind) {
    case 'add':
      return { kind: 'add', task: taskFrom(input.task), origin }
    case 'amend':
      return { kind: 'amend', task: taskId(input.task), patch: patchFrom(input.patch), origin }
    case 'drop':
      return { kind: 'drop', task: taskId(input.task), why: input.why, origin }
    case 'reorder':
      return { kind: 'reorder', order: input.order.map(taskId), origin }
    default: {
      const never: never = input
      return never
    }
  }
}

export function taskFrom(row: QueueRow): Task {
  const routingOverride = row.routingOverride === undefined ? undefined : routingOverrideFrom(row.routingOverride)
  return {
    id: taskId(row.id),
    budget: dollars(row.budget),
    minutes: mins(row.minutes),
    ...(row.stateFile === undefined ? {} : { stateFile: absPath(row.stateFile) }),
    ...(row.planMinutes === undefined ? {} : { planMinutes: mins(row.planMinutes) }),
    lock: row.lock === null ? null : lockId(row.lock),
    brief: row.brief,
    ...(row.project === undefined ? {} : { project: row.project }),
    selfWork: row.selfWork ?? false,
    ...(row.prFollowUp === undefined ? {} : { prFollowUp: row.prFollowUp }),
    ...(row.cwd === undefined ? {} : { cwd: row.cwd === null ? null : absPath(row.cwd) }),
    ...(row.class === undefined ? {} : { class: row.class }),
    ...(row.workKind === undefined ? {} : { workKind: row.workKind }),
    ...(row.authorModel === undefined ? {} : { authorModel: row.authorModel }),
    ...(row.largeOutput === undefined ? {} : { largeOutput: row.largeOutput }),
    ...(row.host === undefined ? {} : { host: row.host }),
    ...(row.paths === undefined ? {} : { paths: row.paths }),
    ...(routingOverride === undefined ? {} : { routingOverride }),
    ...(row.agent === undefined ? {} : { agent: row.agent }),
    ...(row.pools === undefined ? {} : { pools: row.pools }),
    ...(row.fragments === undefined ? {} : { fragments: row.fragments }),
    ...(row.preconditions === undefined ? {} : { preconditions: row.preconditions.map(preconditionFrom) }),
  }
}

export function patchFrom(patch: Extract<ControlFile, { readonly kind: 'amend' }>['patch']): TaskPatch {
  return {
    ...(patch.budget === undefined ? {} : { budget: dollars(patch.budget) }),
    ...(patch.minutes === undefined ? {} : { minutes: mins(patch.minutes) }),
    ...(patch.planMinutes === undefined
      ? {}
      : { planMinutes: patch.planMinutes === null ? null : mins(patch.planMinutes) }),
    ...(patch.cwd === undefined ? {} : { cwd: absPath(patch.cwd) }),
    ...(patch.lock === undefined ? {} : { lock: patch.lock === null ? null : lockId(patch.lock) }),
    ...(patch.preconditions === undefined ? {} : { preconditions: patch.preconditions.map(preconditionFrom) }),
    ...(patch.brief === undefined ? {} : { brief: patch.brief }),
    ...(patch.project === undefined ? {} : { project: patch.project }),
    ...(patch.class === undefined ? {} : { class: patch.class }),
    ...(patch.workKind === undefined ? {} : { workKind: patch.workKind }),
    ...(patch.authorModel === undefined ? {} : { authorModel: patch.authorModel }),
    ...(patch.largeOutput === undefined ? {} : { largeOutput: patch.largeOutput }),
    ...(patch.paths === undefined ? {} : { paths: patch.paths }),
    ...(patch.routingOverride === undefined ? {} : {
      routingOverride: patch.routingOverride === null ? null : routingOverrideFrom(patch.routingOverride),
    }),
    ...(patch.agent === undefined ? {} : { agent: patch.agent }),
    ...(patch.pools === undefined ? {} : { pools: patch.pools }),
    ...(patch.fragments === undefined ? {} : { fragments: patch.fragments }),
  }
}

function preconditionFrom(precondition: NonNullable<QueueRow['preconditions']>[number]): Precondition {
  switch (precondition.kind) {
    case 'always':
      return { kind: 'always' }
    case 'after':
    case 'after-pass':
      return { kind: precondition.kind, tasks: precondition.tasks.map(taskId) }
    case 'file-exists':
      return { kind: 'file-exists', glob: precondition.glob }
    case 'signal':
      return {
        kind: 'signal',
        source: sourceId(precondition.source),
        match: matcherFrom(precondition.match),
        ...(precondition.withinMs === undefined ? {} : { withinMs: duration(precondition.withinMs) }),
      }
    default: {
      const never: never = precondition
      return never
    }
  }
}

function routingOverrideFrom(override: NonNullable<QueueRow['routingOverride']>) {
  return {
    ...(override.family === undefined ? {} : { family: override.family }),
    ...(override.effort === undefined ? {} : { effort: override.effort }),
    ...(override.chain === undefined ? {} : { chain: override.chain.map((step) => ({ family: step.family, effort: step.effort })) }),
  }
}

function matcherFrom(value: unknown): Matcher {
  if (typeof value !== 'object' || value === null || !('kind' in value) || typeof value.kind !== 'string') {
    throw new Error('Invalid queue matcher')
  }
  if (value.kind === 'any') return { kind: 'any' }
  if (value.kind === 'event-kind' && 'is' in value && typeof value.is === 'string') {
    return { kind: 'event-kind', is: value.is }
  }
  if (value.kind === 'field' && 'field' in value && typeof value.field === 'string' && 'equals' in value && isJsonValue(value.equals)) {
    return { kind: 'field', field: value.field, equals: value.equals }
  }
  if (value.kind === 'all' && 'of' in value && Array.isArray(value.of)) {
    return { kind: 'all', of: value.of.map(matcherFrom) }
  }
  throw new Error('Invalid queue matcher')
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value === 'object') return Object.values(value).every(isJsonValue)
  return false
}

export function originFrom(origin: Extract<ControlFile, { readonly kind: 'add' }>['origin']): Origin {
  switch (origin.kind) {
    case 'schedule':
      return origin
    case 'source':
      return { kind: 'source', source: sourceId(origin.source) }
    case 'agent':
      return { kind: 'agent', session: sessionId(origin.session) }
    case 'human':
      return origin
    case 'core':
      return { kind: 'core', rule: ruleId(origin.rule) }
    default: {
      const never: never = origin
      return never
    }
  }
}
