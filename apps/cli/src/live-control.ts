/**
 * What `positronic queue` and `positronic run until` share: which instance a
 * command means, which of its runs are open, and what a run said about a
 * control record it was sent.
 */

import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { QUEUE_FILE_SOURCE, queueView, replayLines } from '@positronic/deciding'
import type { Event, RunState, Task } from '@positronic/deciding'
import type { ControlFile } from '@positronic/records'
import { herdrCall, herdrSession, readText } from '@positronic/runtime'

import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { queueAdmissions } from '../../daemon/src/queue-admissions.js'
import { activeRuns } from './active-run.js'
import { adoptionSeed } from './adoption-safety.js'
import { WRITTEN, sendControl, stateDir } from './control.js'
import type { Env } from './control.js'
import { readConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { readInstanceList } from './instance-list.js'

export type LiveDependencies = {
  readonly env?: Env
  readonly cwd?: string
  readonly now?: () => number
  /** How long to wait for a live run to answer a control record. It reads them about once a second. */
  readonly waitMs?: number
}

export const homeFor = (env: Env): string => env['HOME'] ?? homedir()
export const locksFor = (instance: string, env: Env) =>
  machineLocks({ instance, root: defaultLocksRoot(env, homeFor(env)) })

/**
 * The instance a command means: `--folder`, then `--instance` or
 * `POSITRONIC_INSTANCE`, then the instance folder it is run in, then the only
 * one this machine lists. A phone shell then needs no flag.
 */
export async function instanceFor(
  given: { readonly folder?: string | undefined; readonly instance?: string | undefined }, env: Env, cwd: string,
): Promise<InstallConfig> {
  if (given.folder !== undefined) return readConfig(given.folder)
  const named = given.instance ?? env['POSITRONIC_INSTANCE']
  if (named === undefined && await readText(join(cwd, 'positronic.config.json')) !== null) return readConfig(cwd)
  const { instances } = await readInstanceList(homeFor(env), env)
  const found = named === undefined ? instances : instances.filter((entry) => entry.name === named)
  if (found.length === 1) return readConfig(found[0]!.folder)
  if (named !== undefined) throw new Error(`no instance ${named} on this machine; name its folder with --folder`)
  throw new Error(`name the instance with --instance or --folder${found.length === 0 ? '' : `: ${found.map((entry) => entry.name).join(', ')}`}`)
}

/** A run that has not ended. `live` says a daemon holds it now; without one it applies what it is sent when it resumes. */
export type OpenRun = {
  readonly instance: string
  readonly run: string
  readonly lane: string
  readonly live: boolean
  readonly log: string
  readonly state: RunState
  /** Every row the run has ever taken. The queue loader never adds one of these again. */
  readonly known: ReadonlySet<string>
  /** Those it took from the queue files, rather than from a control record or its first load. */
  readonly fromFiles: ReadonlySet<string>
  /** The rows that count toward the lane's shares in this run, dropped ones included. */
  readonly admitted: ReadonlyMap<string, Task>
}

const lines = async (log: string): Promise<string[]> => {
  const text = await readText(log) ?? ''
  // The daemon may be part way through its last line.
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter((line) => line !== '')
}

const eventsOf = async (log: string): Promise<Event[]> => (await lines(log)).map((line) => JSON.parse(line) as Event)

/** The run as its log stands now. `null` when it has ended or never began. */
export async function readRun(run: Pick<OpenRun, 'instance' | 'run' | 'live' | 'log'>): Promise<OpenRun | null> {
  const text = await lines(run.log)
  const state = replayLines(text, adoptionSeed())
  if (state.lane === null || state.claimedAt === null) return null
  const events = text.map((line) => JSON.parse(line) as Event)
  const known = new Set(events.flatMap((event) =>
    event.kind === 'queue.edited' && event.edit.kind === 'add' ? [String(event.edit.task.id)]
      : event.kind === 'queue.loaded' ? event.tasks.map((task) => String(task.id)) : []))
  const fromFiles = new Set(events.flatMap((event) =>
    event.kind === 'queue.edited' && event.edit.kind === 'add' && event.origin.kind === 'source' && event.origin.source === QUEUE_FILE_SOURCE
      ? [String(event.edit.task.id)] : []))
  return { instance: run.instance, run: run.run, live: run.live, log: run.log, lane: String(state.lane), state, known, fromFiles, admitted: queueAdmissions(events) }
}

/** Every run a daemon holds, and each configured daily run that can be resumed by ID. */
export async function openRuns(config: InstallConfig, env: Env, includeStopped = true): Promise<readonly OpenRun[]> {
  const dir = stateDir(config.name, env, homeFor(env))
  const live = new Set((await activeRuns(config.name, dir, locksFor(config.name, env))).map(({ run }) => run))
  const folders = await readdir(join(dir, 'runs'), { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const daily = new Set(config.lanes.filter((lane) => lane.weekly === undefined).map((lane) => lane.name))
  const runs: OpenRun[] = []
  for (const run of folders.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
    if (!includeStopped && !live.has(run)) continue
    const read = await readRun({ instance: config.name, run, live: live.has(run), log: join(dir, 'runs', run, 'log.jsonl') })
    if (read !== null && (read.live || daily.has(read.lane))) runs.push(read)
  }
  return runs
}

/** Why `id` can no longer be moved, held or dropped, and how to stop it. `null` while no open run has started it. */
export function startedWhy(config: InstallConfig, runs: readonly OpenRun[], id: string): string | null {
  for (const { run, state } of runs) {
    const active = state.running.find((entry) => String(entry.task.id) === id)
    if (active !== undefined) {
      const close = herdrCall(herdrSession(config), 'pane', 'close', String(active.pane))
      return `${id} has started in ${run}, so it cannot be moved, held or dropped. To stop it, close its pane: ${[close.program, ...close.args].join(' ')}`
    }
    const over = queueView(state).some((queued) => String(queued.task.id) === id && queued.kind === 'resolved')
    if (over || state.started.some((task) => String(task) === id)) {
      return `${id} has already run in ${run}, so there is nothing left to move, hold or drop`
    }
  }
  return null
}

/** What a run did with a record. `waiting`: it is on disk, and the run has not read it yet. */
export type Verdict =
  | { readonly kind: 'applied' | 'waiting' }
  | { readonly kind: 'refused'; readonly why: string; readonly detail: string }

const verdictIn = (events: readonly Event[], path: string): Verdict | null => {
  const refused = events.find((event) => event.kind === 'control.rejected' && event.path === path)
  if (refused?.kind === 'control.rejected') return { kind: 'refused', why: 'control.rejected', detail: refused.detail }
  const received = events.find((event) => event.kind === 'control.received' && event.path === path)
  const answer = received === undefined ? undefined
    : events.find((event) => 'causedBy' in event && event.causedBy === received.id)
  if (answer === undefined) return null
  return answer.kind === 'queue.edited' && answer.outcome.kind === 'rejected'
    ? { kind: 'refused', why: answer.outcome.why, detail: answer.outcome.detail }
    : { kind: 'applied' }
}

/** Ask `read` until it answers, or `waitMs` is over. */
export async function waitUntil<T>(read: () => Promise<T | null>, waitMs: number): Promise<T | null> {
  const by = Date.now() + waitMs
  for (;;) {
    const answer = await read()
    if (answer !== null || Date.now() >= by) return answer
    await sleep(200)
  }
}

/** Send `record` to `run` and wait for the log to say what became of it. Throws when it was not written. */
export async function tellRun(run: OpenRun, record: ControlFile, env: Env, now: number, waitMs: number): Promise<Verdict> {
  const sent = await sendControl(run.instance, env, record, now)
  if (sent.code !== WRITTEN) throw new Error(sent.stderr.trim())
  if (!run.live) return { kind: 'waiting' }
  return await waitUntil(async () => verdictIn(await eventsOf(run.log), sent.stdout.trim()), waitMs) ?? { kind: 'waiting' }
}

export const WAIT_MS = 20_000
