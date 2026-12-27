import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { instant, mins } from '../../../packages/deciding/src/index.js'
import type { Event, RunState, Task } from '../../../packages/deciding/src/index.js'
import type { MachineLocks } from '../../../packages/locks/src/index.js'
import { RecordRefused, fileAway, fileProposal, readText } from '../../../packages/runtime/src/index.js'
import type { FileProposalInput, ProposalRetry } from '../../../packages/runtime/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { readQueueFolder } from '../../cli/src/adopt-queues.js'
import { pendingLane } from '../../cli/src/adopted-row.js'
import { eventFold } from './event-fold.js'
import { isRepairRow } from './repair-row.js'
import { briefText } from './task-prompt.js'

/**
 * **A task the run gives up as stuck leaves a row a later run can start.**
 *
 * The run gives a task up in two ways: supervision's last stage (`task.stuck`),
 * or a pane that stayed quiet through its nudge or its backstop
 * (`task.abandoned`). Either files one row in the run's own lane, whose brief
 * says what was tried and quotes the original brief.
 *
 * The row records its filing run, lane and original task. Later attempts of
 * that task share the outstanding retry, while the filing run can withdraw
 * its own row if the original attempt finishes. A retry never files a retry.
 */

const GIVEN_UP: ReadonlySet<string> = new Set(['quiet-after-nudge', 'no-signal-past-backstop'])
const EVIDENCE_MAX = 400
const NAME_MAX = 32

type GivenUp = Extract<Event, { readonly kind: 'task.stuck' | 'task.abandoned' }>

/** The task a row's work began as: a `-resume` child carries on its parent's. */
const rootOf = (task: Task): string => String(task.resumeOf ?? task.id)

/** `retry-<task>-<hash of run and task>`, cut to fit a row name. */
export function retryNameFor(run: string, task: string): string {
  const hash = createHash('sha256').update(`${run}\n${task}`).digest('hex').slice(0, 8)
  const room = NAME_MAX - 'retry-'.length - 1 - hash.length
  return `retry-${task.slice(0, room).replace(/[-_]+$/, '')}-${hash}`
}

const retryBriefPath = (name: string): string => `queue/briefs/${name}.md`

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined

export function retryRowName(item: unknown): string | undefined {
  const row = record(item), name = row?.['name']
  return typeof name === 'string' && retryReference(name, row?.['brief']) ? name : undefined
}

export function retryReference(name: string, brief: unknown): boolean {
  // Also identifies rows from before ownership was recorded, even without Markdown.
  return /^retry-[a-z0-9_-]+-[a-f0-9]{8}$/.test(name) && brief === retryBriefPath(name)
}

export function retryOwner(item: unknown): ProposalRetry | undefined {
  const name = retryRowName(item), owner = record(record(item)?.['retry'])
  const run = owner?.['run'], lane = owner?.['lane'], task = owner?.['task']
  if (typeof run === 'string' && typeof lane === 'string' && typeof task === 'string' && name === retryNameFor(run, task)) {
    return { run, lane, task }
  }
  return undefined
}

type ProposalContext = { readonly log: EventLog; readonly folder: string; readonly clock: () => number; readonly locks: MachineLocks }

/** Files each given-up task's row after a tick's observations. A failure is logged and tried again; it never ends the tick. */
export function stuckProposals(input: ProposalContext): (state: RunState) => Promise<void> {
  const settled = new Set<string>()
  const failures = new Map<string, string>()
  return async (state) => {
    const { runId: run, lane } = state
    if (run === null || lane === null) return
    // An unreadable log is reported by the reads that decide on it; the next tick looks here again.
    const events = await input.log.events().catch((): readonly Event[] => [])
    for (const gaveUp of [...givenUpIn(events)]) {
      const task = taskOf(state, String(gaveUp.task))
      // A repair belongs to its run: a later run that finds the base broken files its own.
      if (task === undefined || retryReference(rootOf(task), task.brief) || isRepairRow(rootOf(task))) continue
      const owner = { run: String(run), lane: String(lane), task: rootOf(task) }
      const name = retryNameFor(owner.run, owner.task)
      const finished = isFinished(state, owner.task)
      const key = finished ? `${name} finished` : name
      if (settled.has(key) || (!finished && isBeingResumed(state, task, gaveUp))) continue
      try {
        const resource = createHash('sha256').update(JSON.stringify([input.folder, lane, owner.task])).digest('hex')
        const acquired = await input.locks.acquire({ kind: 'resource', resource: `stuck-proposal-${resource}` }, { wait: 0 })
        if (acquired.kind !== 'held') continue
        try {
          if (finished) await withdraw(input.folder, owner, name)
          else {
            const outstanding = await findOutstanding(input.folder, owner)
            // Recheck later if another run can still withdraw the outstanding retry.
            if (outstanding === 'other') continue
            if (outstanding === null && !await fileRetryWithNameLock(input, { owner, name, task, events, gaveUp })) continue
          }
          settled.add(key)
        } finally {
          await acquired.lock.release()
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (error instanceof RecordRefused) settled.add(key)
        if (failures.get(key) === message) continue
        failures.set(key, message)
        await input.log.append({ at: instant(input.clock()), kind: 'daemon.fault_observed', operation: 'stuck proposal', task: task.id, message })
          .catch(() => undefined) // the run log may be the fault; the tick goes on
      }
    }
  }
}

const isGivenUp = (event: Event): event is GivenUp =>
  event.kind === 'task.stuck' || (event.kind === 'task.abandoned' && GIVEN_UP.has(event.why))

const givenUpIn = eventFold<Event, GivenUp[]>(() => [], (given, event) => { if (isGivenUp(event)) given.push(event) })

const taskOf = (state: RunState, id: string): Task | undefined =>
  state.queue.find((task) => String(task.id) === id) ?? state.running.find((row) => String(row.task.id) === id)?.task

const isFinished = (state: RunState, root: string): boolean =>
  state.world.finished.some((id) => String(id) === root || String(taskOf(state, String(id))?.resumeOf) === root)

/** An abandoned row with a checkpoint file goes on in a `-resume` child, so the run has not given it up yet. */
const isBeingResumed = (state: RunState, task: Task, gaveUp: GivenUp): boolean =>
  gaveUp.kind === 'task.abandoned' && state.queue.some((other) => other.resumeOf === task.id)

async function findOutstanding(folder: string, owner: ProposalRetry): Promise<'own' | 'other' | null> {
  const name = retryNameFor(owner.run, owner.task)
  const lanes = owner.lane === 'pending' ? ['pending'] : [owner.lane, 'pending']
  for (const lane of lanes) {
    for (const file of await readQueueFolder(folder, lane)) {
      if ('unreadable' in file) continue
      for (const item of file.items) {
        const destination = lane === 'pending' ? pendingLane(item) : null
        if (destination !== null && destination !== owner.lane) continue
        const prior = retryOwner(item)
        if (prior?.task === owner.task && prior.lane === owner.lane) return prior.run === owner.run ? 'own' : 'other'
        if (prior === undefined && retryRowName(item) !== name && await legacyRetryFor(folder, item, owner.task)) return 'other'
      }
    }
  }
  return null
}

async function legacyRetryFor(folder: string, item: unknown, task: string): Promise<boolean> {
  const name = retryRowName(item)
  if (name === undefined || record(item)?.['retry'] !== undefined) return false
  const brief = await readText(join(folder, retryBriefPath(name)))
  return brief?.startsWith(`# Retry \`${task}\`\n\n${filedAs(name)} because an earlier attempt got stuck.\n`) === true
}

async function ownsRetry(path: string, owner: ProposalRetry): Promise<boolean> {
  const text = await readText(path)
  if (text === null) return false
  let rows: unknown
  try { rows = JSON.parse(text) as unknown } catch { return false }
  if (!Array.isArray(rows) || rows.length !== 1) return false
  const prior = retryOwner(rows[0])
  return prior?.run === owner.run && prior.lane === owner.lane && prior.task === owner.task
}

async function withdraw(folder: string, owner: ProposalRetry, name: string): Promise<void> {
  const path = join(folder, 'queue', owner.lane, `${name}.json`)
  if (await ownsRetry(path, owner)) await fileAway(path, join(folder, 'queue', 'archive'))
}

type Retry = {
  readonly folder: string
  readonly owner: ProposalRetry
  readonly name: string
  readonly task: Task
  readonly events: readonly Event[]
  readonly gaveUp: GivenUp
}

async function fileRetryWithNameLock(input: ProposalContext, retry: Omit<Retry, 'folder'>): Promise<boolean> {
  // Coordinate the instance-wide filename check with queue propose, too.
  const resource = `queue-propose-${input.locks.instance}-${retry.name}`
  const acquired = await input.locks.acquire({ kind: 'resource', resource }, { wait: 0 })
  if (acquired.kind !== 'held') return false
  try {
    await fileRetry({ ...retry, folder: input.folder })
    return true
  } finally {
    await acquired.lock.release()
  }
}

async function fileRetry(retry: Retry): Promise<void> {
  const { folder, owner, name, task } = retry
  const original = await briefText(task.brief, folder)
  // The later run never meets a predecessor of this run, and the task had already passed that wait.
  const preconditions = (task.preconditions ?? []).filter(({ kind }) => kind !== 'after' && kind !== 'after-pass')
  const filed = await fileProposal({
    folder, lane: owner.lane, name, agentRepo: folder, retry: owner,
    brief: retryBrief(retry, original),
    cwd: String(task.cwd ?? folder),
    lock: task.lock === null ? null : String(task.lock),
    budget: Number(task.budget),
    minutes: Number(task.minutes) / Number(mins(1)),
    ...(task.planMinutes === undefined ? {} : { planMinutes: Number(task.planMinutes) / Number(mins(1)) }),
    ...(task.project === undefined ? {} : { project: task.project }),
    ...(task.class === undefined ? {} : { class: task.class }),
    ...(task.workKind === undefined ? {} : { workKind: task.workKind as NonNullable<FileProposalInput['workKind']> }),
    ...(task.authorModel === undefined ? {} : { authorModel: task.authorModel }),
    ...(task.agent === undefined ? {} : { agent: task.agent as FileProposalInput['agent'] }),
    ...(task.pools === undefined ? {} : { pools: task.pools.map(String) }),
    ...(task.fragments === undefined ? {} : { fragments: task.fragments }),
    ...(preconditions.length === 0 ? {} : { preconditions: preconditions as FileProposalInput['preconditions'] }),
  })
  // Brief equality is sufficient for CLI idempotence, but cannot establish daemon ownership.
  if (!filed.filed && !await ownsRetry(filed.rowPath, owner)) {
    throw new Error(`Retry name ${name} is already taken`)
  }
}

const filedAs = (name: string): string => `Filed as \`${name}\``

/**
 * Names, paths and pane text go in backticks or quote lines, which `checkBrief`
 * does not read: a pane or an original brief may hold any word.
 */
function retryBrief({ name, task, events, gaveUp }: Retry, original: string): string {
  const through = events.slice(0, events.indexOf(gaveUp) + 1)
  const ids = new Set([String(task.id), rootOf(task)])
  const tried = through.flatMap((event) => 'task' in event && ids.has(String(event.task)) ? stepOf(event) : [])
  return `${[
    `# Retry \`${rootOf(task)}\``,
    '',
    `${filedAs(name)} because an earlier attempt got stuck.`,
    '',
    '## Goal',
    '',
    'Finish the work in the original brief at the end of this file. First read what was tried, and take another way.',
    '',
    '## Intended result',
    '',
    'The original brief is met and the check below passes.',
    '',
    '## What was tried',
    '',
    ...tried,
    '',
    `The attempt worked in \`${String(task.cwd ?? '')}\`. Look there for unfinished changes before you start.`,
    ...(task.stateFile === undefined ? [] : [`It kept notes in \`${String(task.stateFile)}\`.`]),
    '',
    '## Check',
    '',
    '```sh',
    checkOf(original) ?? 'git status --short',
    '```',
    '',
    '## Original brief',
    '',
    ...original.trimEnd().split(/\r?\n/).map((line) => `> ${line}`),
  ].join('\n')}\n`
}

/** One line per step the run took, with the pane text it acted on quoted under it. */
function stepOf(event: Event): readonly string[] {
  switch (event.kind) {
    case 'task.started': return step(event, event.model == null ? 'started' : `started on \`${event.model}\``)
    case 'task.status_asked': return step(event, 'asked for its status, because the screen kept showing the text below', event.evidence)
    case 'task.approach_asked': return step(event, 'asked to change its approach, because the screen kept showing the text below', event.evidence)
    case 'task.stepped_up': return step(event, `marked for a stronger model, \`${event.toModel}\``)
    case 'task.nudged': return step(event, 'asked to finish, because it had gone quiet')
    case 'task.stuck': return event.lastStatus === null
      ? step(event, 'given up as stuck, still showing the text below', event.evidence)
      : step(event, 'given up as stuck, with the last status reply below', event.lastStatus)
    case 'task.abandoned': return step(event, 'given up, because it stayed quiet')
    default: return []
  }
}

function step(event: Event, what: string, evidence?: string): readonly string[] {
  const line = `- ${new Date(Number(event.at)).toISOString()}: ${what}.`
  // `checkBrief` counts a character outside the basic plane as one where its mask counts two.
  const text = evidence?.replace(/\s+/g, ' ').replace(/[\u{10000}-\u{10FFFF}]/gu, '?').trim().slice(0, EVIDENCE_MAX)
  return text ? [line, '', `  > ${text}`, ''] : [line]
}

/** The one-line command under the original brief's own `## Check`, when it has one. */
function checkOf(brief: string): string | undefined {
  const section = /^\s*#{1,6}\s+check\s*#*\s*$/im.exec(brief)
  if (section === null) return undefined
  const command = /```(?:sh|bash|shell)?\s*\n([^`]+)\n```/i.exec(brief.slice(section.index))?.[1]?.trim()
  return command !== undefined && /^[\w./-]+(?:[ \t]+[^\n]+)?$/.test(command) ? command : undefined
}
