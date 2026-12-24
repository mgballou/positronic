import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { instant, mins } from '../../../packages/deciding/src/index.js'
import type { Event, RunState, Task } from '../../../packages/deciding/src/index.js'
import { RecordRefused, archiveFile, fileProposal, readText } from '../../../packages/runtime/src/index.js'
import type { FileProposalInput } from '../../../packages/runtime/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { briefText } from './task-prompt.js'

/**
 * **A task the run gives up as stuck leaves a row a later run can start.**
 *
 * The run gives a task up in two ways: supervision's last stage (`task.stuck`),
 * or a pane that stayed quiet through its nudge or its backstop
 * (`task.abandoned`). Either files one row in the run's own lane, whose brief
 * says what was tried and quotes the original brief.
 *
 * **Once.** The row's name comes from the run and the task, so a restarted
 * daemon meets its own filing. A `-resume` child shares its parent's row. A task
 * that is itself a filed retry files nothing: a person reads that one.
 *
 * **A later run.** The filing run's own queue loader passes over these names
 * (`ownRetryNames`), because the stuck pane may still be open. If the task
 * finishes after all, its row goes to `queue/archive/`.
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

/** The names this run would file its own tasks' retries under, which it must not start itself. */
export function ownRetryNames(state: RunState): readonly string[] {
  const run = state.runId
  return run === null ? [] : state.queue.map((task) => retryNameFor(String(run), rootOf(task)))
}

/** Files each given-up task's row after a tick's observations. A failure is logged and tried again; it never ends the tick. */
export function stuckProposals(input: { readonly log: EventLog; readonly folder: string; readonly clock: () => number }): (state: RunState) => Promise<void> {
  const settled = new Set<string>()
  const failures = new Map<string, string>()
  return async (state) => {
    const { runId: run, lane } = state
    if (run === null || lane === null) return
    // An unreadable log is reported by the reads that decide on it; the next tick looks here again.
    const events = await input.log.events().catch((): readonly Event[] => [])
    for (const gaveUp of events.filter(isGivenUp)) {
      const task = taskOf(state, String(gaveUp.task))
      if (task === undefined) continue
      const root = rootOf(task)
      const name = retryNameFor(String(run), root)
      try {
        if (isFinished(state, root)) {
          if (!settled.has(`${name} finished`)) await withdraw(input.folder, String(lane), name)
          settled.add(`${name} finished`)
        } else if (!settled.has(name) && !isBeingResumed(state, task, gaveUp)) {
          await fileRetry({ folder: input.folder, lane: String(lane), name, task, events, gaveUp })
          settled.add(name)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // A refused row is refused the same way every time; anything else may pass on a later tick.
        if (error instanceof RecordRefused) settled.add(name)
        if (failures.get(name) === message) continue
        failures.set(name, message)
        await input.log.append({ at: instant(input.clock()), kind: 'daemon.fault_observed', operation: 'stuck proposal', task: task.id, message })
          .catch(() => undefined) // the run log may be the fault; the tick goes on
      }
    }
  }
}

const isGivenUp = (event: Event): event is GivenUp =>
  event.kind === 'task.stuck' || (event.kind === 'task.abandoned' && GIVEN_UP.has(event.why))

const taskOf = (state: RunState, id: string): Task | undefined =>
  state.queue.find((task) => String(task.id) === id) ?? state.running.find((row) => String(row.task.id) === id)?.task

const isFinished = (state: RunState, root: string): boolean =>
  state.world.finished.some((id) => String(id) === root || String(taskOf(state, String(id))?.resumeOf) === root)

/** An abandoned row with a checkpoint file goes on in a `-resume` child, so the run has not given it up yet. */
const isBeingResumed = (state: RunState, task: Task, gaveUp: GivenUp): boolean =>
  gaveUp.kind === 'task.abandoned' && state.queue.some((other) => other.resumeOf === task.id)

async function withdraw(folder: string, lane: string, name: string): Promise<void> {
  const path = join(folder, 'queue', lane, `${name}.json`)
  if (await readText(path) !== null) await archiveFile(join(folder, 'queue'), 'archive', path)
}

type Retry = {
  readonly folder: string
  readonly lane: string
  readonly name: string
  readonly task: Task
  readonly events: readonly Event[]
  readonly gaveUp: GivenUp
}

async function fileRetry(retry: Retry): Promise<void> {
  const { folder, lane, name, task } = retry
  const original = await briefText(task.brief, folder)
  if (original.includes(filedAs(String(task.resumeOf ?? task.id)))) return
  // The later run never meets a predecessor of this run, and the task had already passed that wait.
  const preconditions = (task.preconditions ?? []).filter((condition) => condition.kind !== 'after')
  await fileProposal({
    folder, lane, name, agentRepo: folder,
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
    case 'task.stuck': return step(event, 'given up as stuck, still showing the text below', event.evidence)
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
