import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { WorkRecordSchema } from '@positronic/records'
import type {
  HandoffFailure, Produced, ReportBack, ReportBackAddress, WorkRecord,
} from '@positronic/records'

import { deliverReportBack, type ReportBackPaneResolver } from './report-back.js'
import { RecordUnreadable } from './errors.js'
import { recordFile, repository, type RecordFile } from './repository.js'
import { admitWorkRecord, type IntegrationLanePool, type PoolAdmission } from './work-pool.js'

/** The harness lifecycle needed by handoffs, injected so callers own I/O. */
export interface HandoffHarness {
  /** Start a session, carrying the readiness evidence used to admit its first prompt. */
  start(request: {
    readonly id: string
    readonly harness: string
    readonly repo: string
    readonly ask: string
    readonly stops: readonly string[]
    readonly model: string
    readonly integrationLane: string
    readonly preserveWorktree?: boolean
  }): Promise<HandoffStartResult>
  /** Observe a named session before resolving an interrupted chain start. */
  hasSession?(id: string): Promise<boolean>
  /** End the current agent turn at a requested named stop. */
  stop(sessionId: string, stop: string): Promise<void>
  /** Continue the existing session with the answer to its stop. */
  resume(sessionId: string, reply: string): Promise<void>
}

export type HandoffStartResult = string
  | { readonly sessionId: string; readonly readiness: 'verified' | 'unverified' }
  | { readonly sessionId: string | null; readonly readiness: 'blocked'; readonly detail: string }

/** Where report-backs go: the role is resolved to a pane only when one is delivered. */
export interface HandoffReportBack {
  readonly resolver: ReportBackPaneResolver
  deliver(pane: string, body: string): Promise<void>
}

export interface HandoffPorts {
  readonly harness: HandoffHarness
  readonly reportBack: HandoffReportBack
}

/** One persisted work record for a handoff and its stable harness session. */
export type HandoffRecord = Extract<WorkRecord, { origin: 'handoff' }>

/** Handoff lifecycle access over the canonical work-record repository. */
const workRecords = recordFile(WorkRecordSchema)
export const handoffRecords: RecordFile<HandoffRecord> = {
  read: async (path) => {
    const record = await workRecords.read(path)
    if (record === null) return null
    if (record.origin !== 'handoff') throw new RecordUnreadable(path, 'expected a handoff-origin work record')
    return record
  },
  write: async (path, record) => workRecords.write(path, record),
  create: async (path, record) => workRecords.create(path, record),
}

export interface StartHandoffRequest {
  /** Defaults to a fresh `handoffId()`. It names the sentinel's task, so it is a task id. */
  readonly id?: string
  readonly recordPath: string
  /** The caller holds the handoff lock and has confirmed the old agent is gone. */
  readonly replaceStopped?: boolean
  readonly repo: string
  readonly harness: string
  readonly ask: string
  readonly stops: readonly string[]
  readonly returnAddress: ReportBackAddress
  readonly integrationLane: string
  readonly model: WorkRecord['model']
  readonly budgetDollars?: number
  /** The lane's pool; the handoff is admitted to it before anything launches. */
  readonly pool: IntegrationLanePool
}

export type StartedHandoff = { readonly record: HandoffRecord; readonly pool: IntegrationLanePool }

/** What a finished handoff leaves: the sentinel's outcome, next step and produced work. */
export interface HandoffResult {
  readonly outcome: string
  readonly next: string | null
  readonly produced: readonly Produced[]
  readonly cost?: WorkRecord['cost']
}

/** The lane's pool refused the handoff, so nothing was claimed or launched. */
export class HandoffRefused extends Error {
  override name = 'HandoffRefused'

  constructor(
    readonly reason: Extract<PoolAdmission, { kind: 'refused' }>['reason'],
    readonly spentDollars: number,
  ) {
    super(`Handoff refused by its lane pool: ${reason} (spent $${String(spentDollars)})`)
  }
}

/** A harness operation failed. The failure is on the record, ready for `retry`. */
export class HandoffHarnessFailed extends Error {
  override name = 'HandoffHarnessFailed'

  constructor(readonly record: HandoffRecord) {
    const failure = record.handoff.failure
    super(`Handoff ${record.id} ${failure?.operation ?? 'operation'} failed: ${failure?.reason ?? 'unknown'}`)
  }
}

/** The session launched but its record could not be written; the session id is the only handle. */
export class HandoffUnrecorded extends Error {
  override name = 'HandoffUnrecorded'

  constructor(
    readonly recordPath: string,
    readonly sessionId: string,
    readonly reason: string,
  ) {
    super(`Handoff session ${sessionId} is running but ${recordPath} was not updated: ${reason}`)
  }
}

/** A fresh handoff id that is also a valid sentinel task id. */
export const handoffId = (): string => `h-${randomBytes(6).toString('hex')}`

/** The sentinel a finished handoff writes in the instance's canonical store. */
export const sentinelPathFor = (stateDirectory: string, task: string): string =>
  join(stateDirectory, 'sentinels', `${task}.json`)

const now = (): string => new Date().toISOString()
const why = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown)) || 'no reason given'

/**
 * Admit, claim, then launch. The claim is an exclusive create, so a duplicate
 * start or an invalid record is refused before any agent exists.
 */
export const startHandoff = async (request: StartHandoffRequest, ports: HandoffPorts): Promise<StartedHandoff> => {
  const id = request.id ?? handoffId()
  const claimed: HandoffRecord = {
    id,
    origin: 'handoff',
    repo: request.repo,
    brief: request.ask,
    harness: request.harness,
    integrationLane: request.integrationLane,
    model: request.model,
    returnAddress: request.returnAddress,
    state: 'queued',
    createdAt: now(),
    startedAt: null,
    ...(request.budgetDollars === undefined ? {} : { budgetDollars: request.budgetDollars }),
    cost: { dollars: null, tokens: null },
    sentinel: null,
    handoff: {
      sessionId: null,
      readiness: null,
      ...(request.replaceStopped === true ? { preserveWorktree: true } : {}),
      stops: [...request.stops],
      completedStops: [],
      atStop: null,
      lastReply: null,
      failure: null,
      reports: [],
    },
  }

  const replacing = request.replaceStopped === true
  if (replacing && (await handoffRecords.read(request.recordPath))?.state !== 'stopped') {
    throw new Error(`Handoff ${id} is no longer stopped`)
  }
  const pool = replacing ? { ...request.pool, records: request.pool.records.filter((record) => record.id !== id) } : request.pool
  const admission = admitWorkRecord(pool, claimed)
  if (admission.kind === 'refused') throw new HandoffRefused(admission.reason, admission.spentDollars)
  if (replacing) {
    await handoffRecords.write(request.recordPath, claimed)
  } else if (!(await handoffRecords.create(request.recordPath, claimed))) {
    throw new Error(`A handoff record already exists at ${request.recordPath}`)
  }
  return { record: await launch(request.recordPath, claimed, ports), pool: admission.pool }
}

const launch = async (
  recordPath: string, record: HandoffRecord, ports: HandoffPorts, preserveWorktree = record.handoff.preserveWorktree === true,
): Promise<HandoffRecord> => {
  let sessionId: string
  let readiness: 'verified' | 'unverified' | 'blocked' | null = null
  try {
    const started = await ports.harness.start({
      id: record.id,
      harness: record.harness,
      repo: record.repo,
      ask: record.brief,
      stops: record.handoff.stops,
      model: record.model.resolved ?? record.model.requested ?? '',
      integrationLane: record.integrationLane,
      ...(preserveWorktree ? { preserveWorktree } : {}),
    })
    if (typeof started === 'string') {
      sessionId = started
    } else if (started.readiness === 'blocked') {
      const failure: HandoffFailure = {
        operation: 'start', stop: null, reply: null, reason: started.detail,
        at: now(),
        attempts: record.handoff.failure?.operation === 'start' ? record.handoff.failure.attempts + 1 : 1,
      }
      const blocked: HandoffRecord = {
        ...record,
        state: 'needs-person',
        handoff: {
          ...record.handoff,
          sessionId: started.sessionId,
          readiness: 'blocked',
          failure,
        },
      }
      return await report(
        recordPath, blocked, 'failed', `Handoff ${record.id} is blocked: ${started.detail}`, ports.reportBack,
      )
    } else {
      sessionId = started.sessionId
      readiness = started.readiness
    }
  } catch (thrown: unknown) {
    return failed(recordPath, record, { operation: 'start', stop: null, reply: null }, thrown, ports.reportBack)
  }

  const running: HandoffRecord = {
    ...record,
    state: 'working',
    startedAt: now(),
    handoff: { ...record.handoff, sessionId, readiness, failure: null },
  }
  try {
    await handoffRecords.write(recordPath, running)
  } catch (thrown: unknown) {
    throw new HandoffUnrecorded(recordPath, sessionId, why(thrown))
  }
  return running
}

/** Stop a running session at one of its requested named stops and report back. */
export const stopAt = async (recordPath: string, stop: string, ports: HandoffPorts): Promise<HandoffRecord> => {
  const record = await requireHandoff(recordPath)
  if (record.state !== 'working') throw new Error(`Cannot stop a handoff while it is ${record.state}`)
  if (!record.handoff.stops.includes(stop)) throw new Error(`Handoff has no named stop ${stop}`)
  if (record.handoff.completedStops.includes(stop)) throw new Error(`Handoff already reached named stop ${stop}`)
  return stopSession(recordPath, record, stop, ports)
}

const stopSession = async (
  recordPath: string,
  record: HandoffRecord,
  stop: string,
  ports: HandoffPorts,
): Promise<HandoffRecord> => {
  try {
    await ports.harness.stop(session(record), stop)
  } catch (thrown: unknown) {
    return failed(recordPath, record, { operation: 'stop', stop, reply: null }, thrown, ports.reportBack)
  }
  const stopped: HandoffRecord = {
    ...record,
    state: 'needs-person',
    handoff: {
      ...record.handoff,
      atStop: stop,
      completedStops: [...record.handoff.completedStops, stop],
      failure: null,
    },
  }
  const body = `Handoff ${record.id} reached stop ${stop} in ${record.repo} and waits for your answer.`
  return report(recordPath, stopped, 'stop', body, ports.reportBack)
}

/** Resume a stopped handoff through its existing harness session. */
export const resume = async (recordPath: string, reply: string, ports: HandoffPorts): Promise<HandoffRecord> => {
  const record = await requireHandoff(recordPath)
  if (record.state === 'done') throw new Error('Cannot resume a finished handoff')
  if (record.handoff.failure !== null) {
    throw new Error(`Handoff ${record.id} has a failed ${record.handoff.failure.operation}; retry it first`)
  }
  if (record.state !== 'needs-person' || record.handoff.atStop === null) {
    throw new Error(`Cannot resume a handoff while it is ${record.state}`)
  }
  return resumeSession(recordPath, record, reply, ports)
}

const resumeSession = async (
  recordPath: string,
  record: HandoffRecord,
  reply: string,
  ports: HandoffPorts,
): Promise<HandoffRecord> => {
  try {
    await ports.harness.resume(session(record), reply)
  } catch (thrown: unknown) {
    const failure = { operation: 'resume', stop: record.handoff.atStop, reply } as const
    return failed(recordPath, record, failure, thrown, ports.reportBack)
  }
  const resumed: HandoffRecord = {
    ...record,
    state: 'working',
    handoff: { ...record.handoff, atStop: null, lastReply: reply, failure: null },
  }
  await handoffRecords.write(recordPath, resumed)
  return resumed
}

/** Run the failed harness operation again, with the stop or reply it had. */
export const retry = async (
  recordPath: string, ports: HandoffPorts,
  options: { /** The caller holds the chain lock. */ readonly chainStart?: boolean } = {},
): Promise<HandoffRecord> => {
  const record = await requireHandoff(recordPath)
  if (record.state === 'stopped') throw new Error('Cannot retry an abandoned handoff')
  const failure = record.handoff.failure
  if (options.chainStart && (record.state === 'queued' || failure?.operation === 'start')) {
    // Keep the previous failure count while marking a new attempt before
    // calling the harness. Recovery can adopt the session if this process dies.
    const queued: HandoffRecord = {
      ...record, state: 'queued', handoff: { ...record.handoff, sessionId: null, readiness: null },
    }
    await handoffRecords.write(recordPath, queued)
    return launch(recordPath, queued, ports, true)
  }
  if (record.state === 'queued') throw new Error(`Handoff ${record.id} is already queued for launch`)
  if (failure === null) {
    throw new Error(`Handoff ${record.id} has no failed operation to retry`)
  }
  if (failure.operation === 'start') return launch(recordPath, record, ports)
  if (failure.operation === 'stop') return stopSession(recordPath, record, failure.stop ?? '', ports)
  return resumeSession(recordPath, record, failure.reply ?? '', ports)
}

/** End a handoff that will not be finished, such as one whose launch keeps failing. */
export const abandon = async (recordPath: string): Promise<HandoffRecord> => {
  const record = await requireHandoff(recordPath)
  if (record.state === 'done' || record.state === 'stopped') {
    throw new Error(`Cannot abandon a handoff that is already ${record.state}`)
  }
  const abandoned: HandoffRecord = { ...record, state: 'stopped', finishedAt: now() }
  await handoffRecords.write(recordPath, abandoned)
  return abandoned
}

/**
 * Finish a running handoff with its result. The sentinel is checked and
 * written before the record says `done`, and the chat is told.
 */
export const finish = async (
  recordPath: string,
  result: HandoffResult,
  ports: HandoffPorts,
  sentinelDirectory: string,
  options: { readonly report?: boolean } = {},
): Promise<HandoffRecord> => {
  const record = await requireHandoff(recordPath)
  if (record.state === 'done') {
    if (options.report === false) return record
    throw new Error('Handoff is already finished')
  }
  if (record.state === 'stopped') throw new Error('Cannot finish a stopped handoff')
  if (record.handoff.atStop !== null) {
    throw new Error(`Handoff waits at stop ${record.handoff.atStop}; resume it before finishing`)
  }
  if (record.handoff.failure !== null) {
    throw new Error(`Handoff ${record.id} has a failed ${record.handoff.failure.operation}; retry or abandon it`)
  }
  if (record.state !== 'working') throw new Error(`Cannot finish a handoff while it is ${record.state}`)

  const finishedAt = now()
  const sentinel = sentinelPathFor(sentinelDirectory, record.id)
  await mkdir(dirname(sentinel), { recursive: true })
  await repository('sentinel').write(sentinel, {
    task: record.id,
    finished_at: finishedAt,
    elapsed_minutes: elapsedMinutes(record.startedAt ?? null, finishedAt),
    status: 'done',
    outcome: result.outcome,
    next: result.next,
    produced: [...result.produced],
    checks: [],
  })

  const finished: HandoffRecord = {
    ...record,
    state: 'done',
    finishedAt,
    cost: result.cost ?? record.cost,
    sentinel,
  }
  if (options.report === false) {
    await handoffRecords.write(recordPath, finished)
    return finished
  }
  return report(recordPath, finished, 'done', `Handoff ${record.id} finished: ${result.outcome}`, ports.reportBack)
}

/** Deliver every report-back still owed, for example once the chat has a pane again. */
export const deliverReports = async (recordPath: string, reportBack: HandoffReportBack): Promise<HandoffRecord> =>
  deliverPending(recordPath, await requireHandoff(recordPath), reportBack)

const elapsedMinutes = (startedAt: string | null, finishedAt: string): number | null =>
  startedAt === null ? null : Math.max(0, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 600) / 100)

const session = (record: HandoffRecord): string => {
  if (record.handoff.sessionId === null) throw new Error(`Handoff ${record.id} has no session`)
  return record.handoff.sessionId
}

/** Keep the failure on the record and tell the chat, then raise it. */
const failed = async (
  recordPath: string,
  record: HandoffRecord,
  attempt: Pick<HandoffFailure, 'operation' | 'stop' | 'reply'>,
  thrown: unknown,
  reportBack: HandoffReportBack,
): Promise<never> => {
  const previous = record.handoff.failure
  const failure: HandoffFailure = {
    ...attempt,
    reason: why(thrown),
    at: now(),
    attempts: previous?.operation === attempt.operation ? previous.attempts + 1 : 1,
  }
  const blocked: HandoffRecord = { ...record, state: 'needs-person', handoff: { ...record.handoff, failure } }
  const body = `Handoff ${record.id} ${attempt.operation} failed: ${failure.reason}`
  throw new HandoffHarnessFailed(await report(recordPath, blocked, 'failed', body, reportBack))
}

/** Persist the report-back first, so a failed delivery is still owed. */
const report = async (
  recordPath: string,
  record: HandoffRecord,
  event: ReportBack['event'],
  body: string,
  reportBack: HandoffReportBack,
): Promise<HandoffRecord> => {
  const owed: ReportBack = { event, body, at: now(), deliveredAt: null, attempts: 0 }
  const withReport: HandoffRecord = { ...record, handoff: { ...record.handoff, reports: [...record.handoff.reports, owed] } }
  await handoffRecords.write(recordPath, withReport)
  return deliverPending(recordPath, withReport, reportBack)
}

/** Deliver owed report-backs in order, stopping at the first that cannot go. */
const deliverPending = async (
  recordPath: string,
  record: HandoffRecord,
  reportBack: HandoffReportBack,
): Promise<HandoffRecord> => {
  const reports = [...record.handoff.reports]
  for (const [index, owed] of reports.entries()) {
    if (owed.deliveredAt !== null) continue
    let delivered = false
    try {
      delivered = await deliverReportBack(record.returnAddress, reportBack.resolver, (pane) =>
        reportBack.deliver(pane, owed.body))
    } catch {
      delivered = false
    }
    reports[index] = { ...owed, attempts: owed.attempts + 1, deliveredAt: delivered ? now() : null }
    if (!delivered) break
  }
  const updated: HandoffRecord = { ...record, handoff: { ...record.handoff, reports } }
  await handoffRecords.write(recordPath, updated)
  return updated
}

const requireHandoff = async (recordPath: string): Promise<HandoffRecord> => {
  const record = await handoffRecords.read(recordPath)
  if (record === null) throw new Error(`No handoff record at ${recordPath}`)
  return record
}
