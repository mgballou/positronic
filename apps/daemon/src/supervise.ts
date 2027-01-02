import type { AdapterReadiness, AdapterStartRequest, IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import type { AbandonReason, EventDraft, RunState, Signal, Task, TaskId } from '../../../packages/deciding/src/index.js'
import { activePoolLimitHold, addTo, holdsOnPool, lastSignalOf, limitResetOf, millis, mins, paneId, poolFor, poolLimitedUntil, poolLimitHolds, restartedNotice, ruleId } from '../../../packages/deciding/src/index.js'
import type { Instant } from '../../../packages/deciding/src/primitives.js'
import type { ChosenAgent, RunnerFaultName } from '../../../packages/deciding/src/task-agent.js'
import { gitEnvFor, grantsGitPaths, launchArgsFor, sourceFilesFor, whyLinkCannotRun } from '../../../packages/deciding/src/task-agent.js'
import type { PoolAgentConfig } from '../../../packages/deciding/src/config.js'
import { namesPaneAgent } from '../../../packages/deciding/src/pane-agent.js'
import { groundedNotice, taskBriefText } from '../../../packages/deciding/src/prompt.js'
import type { FragmentReader } from '../../../packages/deciding/src/prompt.js'
import { gitGrantsFor, gitPathsFor } from '../../../packages/runtime/src/git-paths.js'
import { actOnScreen, classifyScreen, paneStep } from '../../../packages/deciding/src/screens/index.js'
import type { ClassifiedScreen, PaneMemory, PaneStep } from '../../../packages/deciding/src/screens/index.js'
import { UnconfirmedHerdrPane } from './herdr-task.js'
import { sendPromptOnce } from './send-prompt.js'
import type { PaneSight } from '../../../packages/hosts/src/context.js'
import type { HarnessAdapterName } from '../../../packages/deciding/src/adapters/harness.js'

export type PaneObservation =
  | PaneSight
  | { readonly kind: 'fault'; readonly detail: string; readonly unconfirmedPane?: true }
  /** The task's host did not answer: nothing is known about the agent, and nothing is concluded. */
  | { readonly kind: 'unknown' }

export type StartAndObserveTask = {
  readonly task: Task
  readonly state: RunState
  readonly chosen: ChosenAgent
  /** `poolAgentFor` on the pane's pool: the permission mode and settings a Claude pane starts with. */
  readonly poolAgent?: PoolAgentConfig
  /** The instance root whose `var` an agy pane may write. */
  readonly agentRepo?: string
  /**
   * The git paths of the row's own `cwd` that a Codex or Copilot pane is granted.
   * `gitPathsFor` unless a test passes its own; asked only for a kind that takes the grant.
   */
  readonly gitPaths?: (cwd: string) => Promise<readonly string[]>
  readonly adapter: IntegrationAdapter
  readonly now: Instant
  readonly pool?: string
  /** The agent host admission chose for this row; it rides in the adapter's start request. */
  readonly host?: string
  readonly chainIndex?: number
  readonly attempt?: number
  readonly cleanupTask?: (task: string, pane?: ReturnType<typeof paneId>) => Promise<void>
  readonly waitedSeconds?: number
  readonly runnerFaults?: readonly { readonly runner: string; readonly fault: RunnerFaultName }[]
  readonly append: (event: EventDraft) => Promise<unknown>
  readonly sendPrompt: (name: string, prompt: string) => Promise<void>
  /** The whole prompt the task starts with (`taskPromptText`); absent, the row's brief and its fragments. */
  readonly preparedPrompt?: string
  readonly taskPrompt?: (brief: string, reader: FragmentReader, task: string) => Promise<string>
  readonly observePane: (pane: ReturnType<typeof paneId>, task?: string) => Promise<PaneObservation>
  /** Records the pane read. True when an earlier block still stands despite an inconclusive read. */
  readonly paneObserved?: (observation: PaneObservation, pane: ReturnType<typeof paneId>) => Promise<boolean>
  /** Presses keys in the task's pane: the screen reader's answer to a dialog it knows. */
  readonly sendKeys?: (name: string, keys: readonly string[]) => Promise<void>
  /** Reads the pool's meter for a usage limit whose line names no reset this can use. */
  readonly readLimit?: (pool: string, kind: ChosenAgent['kind']) => Promise<LimitReading | null>
  /** What the last read of each task's pane saw, by task id. The daemon keeps one map across ticks. */
  readonly paneMemory?: Map<string, PaneMemory>
}

export type ObserveTask = Omit<StartAndObserveTask, 'sendPrompt'> & {
  readonly pane: ReturnType<typeof paneId>
  readonly alreadyFaulted?: boolean
  /** Reads the task's sentinel again; true when it now counts the task finished. */
  readonly rereadSentinel?: (task: Task['id']) => Promise<boolean>
}

/**
 * **What the pool's own meter says about its limit**, asked when the pane's line
 * names no reset. `null` is no answer. `resetsAt` is when the spent window opens.
 */
export type LimitReading = { readonly spent: boolean; readonly resetsAt: Instant | null }

export async function renderStartPrompt(
  task: Task, state: RunState, chosen: ChosenAgent, taskPrompt?: StartAndObserveTask['taskPrompt'],
): Promise<string> {
  const grounding = groundedNotice(state)
  const reader: FragmentReader = { ...(chosen.kind === undefined ? {} : { agentKind: chosen.kind }), ...(task.fragments === undefined ? {} : { declared: task.fragments }) }
  const brief = taskPrompt === undefined ? taskBriefText(task.brief, reader) : await taskPrompt(task.brief, reader, String(task.id))
  const notices = [grounding, restartedNotice(state, task.id)].filter((notice) => notice !== null)
  if (task.resumeOf !== undefined && task.stateFile !== undefined) {
    notices.push(`Before continuing ${task.resumeOf}, read ${JSON.stringify(task.stateFile)} and resume from the saved progress. Use ${task.id} for your sentinel.`)
  }
  return [...notices, brief].join('\n\n')
}

/** Start the selected adapter with the row's brief, then turn its pane reading into an event. */
export async function startAndObserveTask(input: StartAndObserveTask): Promise<{
  readonly pane: ReturnType<typeof paneId>
  readonly observation: PaneObservation
} | undefined> {
  const { task, chosen, adapter, now, append } = input
  const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const
  await append({
    at: now, kind: 'task.starting', task: task.id, attempt: input.attempt ?? 1, origin, causedBy: null,
  })
  let started: Awaited<ReturnType<IntegrationAdapter['start']>>
  try {
    started = await adapter.start(await startRequestFor(input))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (detail.includes('pane_not_found')) {
      await recordPaneNotFound(input, now, origin)
      return
    }
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code : undefined
    await append({
      at: now, kind: 'task.start_attempt_failed', task: task.id, attempt: input.attempt ?? 1, message: detail,
      ...(code === undefined ? {} : { code }), screen: refusedScreen(error), origin, causedBy: null,
    })
    return
  }

  const pane = paneId(started.runner)
  try {
    await append({ at: now, kind: 'task.start_pane', task: task.id, pane, attempt: input.attempt ?? 1, origin, causedBy: null })
  } catch (error) {
    try { await input.cleanupTask?.(String(task.id)) } catch { /* preserve the event-log failure */ }
    throw error
  }
  try {
    await append({
      at: now,
      kind: 'task.started',
      task: task.id,
      pane,
      model: chosen.model ?? null,
      effort: chosen.effort ?? null,
      ...(chosen.pool === undefined ? {} : { pool: chosen.pool }),
      ...(input.pool === undefined ? {} : { pool: input.pool }),
      ...(input.chainIndex === undefined ? {} : { chainIndex: input.chainIndex }),
      ...(input.waitedSeconds === undefined ? {} : { waitedSeconds: input.waitedSeconds }),
      origin,
      causedBy: null,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code : undefined
    await append({
      at: now, kind: 'task.start_attempt_failed', task: task.id, attempt: input.attempt ?? 1, message: detail,
      ...(code === undefined ? {} : { code }), origin, causedBy: null,
    })
    throw error
  }

  if (await stoppedBeforePrompt({ ...input, pane })) return

  if (!await putBrief(input)) return

  return { pane, observation: await observeTask({ ...input, pane }) }
}

/** Put the row's brief into its pane. False, with a fault raised, when the pane did not take it. */
async function putBrief(input: StartAndObserveTask): Promise<boolean> {
  const { task, chosen, now, append } = input
  const refused = async (error: unknown): Promise<false> => {
    await append({
      at: now,
      kind: 'fault.raised',
      fault: { kind: 'harness-unreachable', detail: `task prompt was not accepted: ${error instanceof Error ? error.message : String(error)}` },
    })
    return false
  }
  let text: string
  try {
    text = input.preparedPrompt ?? await renderStartPrompt(task, input.state, chosen, input.taskPrompt)
  } catch (error) {
    return refused(error)
  }
  const outcome = await sendPromptOnce({
    append, clock: () => now, prompt: 'task-brief', to: String(task.id), slots: { task: String(task.id) },
    send: () => input.sendPrompt(String(task.id), text),
  })
  return outcome.kind === 'sent' ? true : refused(outcome.error)
}

/**
 * What the adapter is asked to start. The row's own repo is granted to the sandboxed runners
 *, with the git settings that keep them off `.git/config`; a cwd in no
 * repo grants nothing. Codex's grants go relative to its cwd so the launch line herdr types stays
 * under 1,024 bytes.
 */
async function startRequestFor(input: StartAndObserveTask): Promise<AdapterStartRequest> {
  const { task, chosen } = input
  const kind = chosen.kind ?? ''
  const modelWhy = kind === 'agy' ? whyLinkCannotRun(chosen, kind, input.state.pools) : null
  if (modelWhy !== null) throw new Error(`Cannot start ${kind} task: ${modelWhy}`)
  const cwd = String(task.cwd)
  const gitPaths = grantsGitPaths(kind) ? await (input.gitPaths ?? gitPathsFor)(cwd) : []
  const gitEnv = gitEnvFor(kind, gitPaths, chosen.env)
  const grants = await gitGrantsFor(kind, cwd, gitPaths)
  const env = chosen.env === undefined && gitEnv === undefined ? undefined : { ...chosen.env, ...gitEnv }
  return {
    name: String(task.id),
    attempt: input.attempt ?? 1,
    model: chosen.model ?? '',
    ...(chosen.effort === undefined ? {} : { effort: chosen.effort }),
    cwd,
    args: launchArgsFor(kind, chosen, input.agentRepo, input.poolAgent, grants),
    ...(env === undefined ? {} : { env }),
    ...(sourceFilesFor(chosen).length === 0 ? {} : { sourceFiles: sourceFilesFor(chosen) }),
    ...(kind === 'claude' && namesPaneAgent(input.poolAgent) ? { poolAgent: input.poolAgent } : {}),
    ...(input.host === undefined ? {} : { host: input.host }),
  }
}

/** The pane screen a refused launch read before closing its workspace, or null when it read none. */
function refusedScreen(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'screen' in error && typeof error.screen === 'string'
    ? error.screen : null
}

async function recordPaneNotFound(
  input: StartAndObserveTask,
  now: Instant,
  origin: { readonly kind: 'core'; readonly rule: ReturnType<typeof ruleId> },
): Promise<void> {
  const { task, append } = input
  const standing = input.state.fault?.fault
  const hasPriorFailure = input.state.fault !== null &&
    standing?.kind === 'agent-start-refused' && standing.task === task.id &&
    standing.detail === 'pane_not_found' && input.state.fault.attempts.length > 0
  if (hasPriorFailure) {
    await append({
      at: now,
      kind: 'task.abandoned',
      task: task.id,
      why: 'pane-closed',
      lastSignal: { kind: 'went-working', at: now },
      origin,
      causedBy: null,
    })
    await append({ at: now, kind: 'fault.cleared' })
    return
  }
  await append({
    at: now,
    kind: 'fault.raised',
    fault: {
      kind: 'agent-start-refused',
      agent: input.chosen.kind ?? 'unknown',
      task: task.id,
      attempts: 0,
      detail: 'pane_not_found',
    },
  })
}

export type AbandonTask = {
  readonly task: TaskId
  readonly pane?: ReturnType<typeof paneId>
  /** The run as replayed before this abandon: the locks it names are the ones the task holds. */
  readonly state: RunState
  readonly why: AbandonReason
  readonly lastSignal: Signal
  readonly now: Instant
  readonly append: (event: EventDraft) => Promise<unknown>
  readonly cleanupTask?: (task: string, pane?: ReturnType<typeof paneId>) => Promise<void>
}

/**
 * End a task the run will not hear from again: clean up the pane while the task's claim and locks
 * still block another dispatch, then append `task.abandoned`, then `lock.released` for each lock
 * the task holds.
 *
 * The release follows the abandon so the log reads in the order the reducer applies them. Only a
 * hold of this run's own is released; a hold another run owns carries a `run` and is not ours.
 * A cleanup failure is recorded and does not undo the abandon.
 */
export async function abandonTask(input: AbandonTask): Promise<void> {
  const { task, state, append } = input
  const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const
  const cleanupError = await cleanUp(input.cleanupTask, task, input.pane)
  await append({ at: input.now, kind: 'task.abandoned', task, why: input.why, lastSignal: input.lastSignal, origin, causedBy: null })
  await releaseLocksOf(task, state, input.now, append)
  if (cleanupError !== null) await recordCleanupFault(task, cleanupError, input.now, append)
}

/** What went wrong closing the task's pane, or null. */
async function cleanUp(cleanupTask: AbandonTask['cleanupTask'], task: TaskId, pane?: ReturnType<typeof paneId>): Promise<{ readonly error: unknown } | null> {
  try {
    await cleanupTask?.(String(task), pane)
    return null
  } catch (error) {
    return { error }
  }
}

async function releaseLocksOf(task: TaskId, state: RunState, now: Instant, append: AbandonTask['append']): Promise<void> {
  for (const hold of state.locks.filter((lock) => lock.by === task && lock.run === undefined)) {
    await append({
      at: now, kind: 'lock.released', lock: hold.lock, task,
      origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
    })
  }
}

async function recordCleanupFault(task: TaskId, { error }: { readonly error: unknown }, now: Instant, append: AbandonTask['append']): Promise<void> {
  await append({
    at: now, kind: 'daemon.fault_observed', operation: 'abandoned task cleanup', task,
    message: error instanceof Error ? error.message : String(error),
  })
}

/** Read a started pane and append the recovery evidence for a close or named fault. */
export async function observeTask(input: ObserveTask): Promise<PaneObservation> {
  const { task, chosen, adapter, now, append, pane } = input
  const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const
  let observation: PaneObservation
  try {
    observation = await input.observePane(pane, String(task.id))
  } catch (error) {
    observation = {
      kind: 'fault', detail: error instanceof Error ? error.message : String(error),
      ...(error instanceof UnconfirmedHerdrPane ? { unconfirmedPane: true } : {}),
    }
  }
  const waiting = await input.paneObserved?.(observation, pane)
  if (observation.kind === 'unknown') return observation
  if (observation.kind === 'closed') {
    // An agent that writes its sentinel and exits is finished, not abandoned.
    if (await input.rereadSentinel?.(task.id)) return observation
    // A limit ended this pane, not the work: the row goes back to the queue and starts again at the reset.
    if (limitStopped(input) || await meterSaysSpent(input)) {
      await returnToQueue(input)
      return observation
    }
    await abandonTask({
      task: task.id, pane, state: input.state, why: 'pane-closed', lastSignal: { kind: 'went-working', at: now },
      now, append, ...(input.cleanupTask === undefined ? {} : { cleanupTask: input.cleanupTask }),
    })
    return observation
  }
  if (observation.kind === 'fault' || observation.blocked !== undefined) return observation
  if (waiting) return { kind: 'unknown' }
  if (observation.screenFault !== undefined) return { kind: 'fault', detail: observation.screenFault }

  const screen = classifiedFor(chosen.kind, observation.screen)
  const readiness = readinessOf(adapter, screen, observation.screen)
  if (readiness.kind === 'usage-limit') {
    const held = await holdForLimit(input, readiness.retryFace, observation.screen)
    if (held) return { kind: 'open', screen: observation.screen, working: false }
  }
  const acted = screen === null ? null : await actOnWaitingScreen(input, screen)
  if (acted !== null) return acted
  // The limit's `continue` has just gone in and the pane has not repainted: not a fault, and not a new limit.
  if (readiness.kind === 'usage-limit') return observation
  if (readiness.kind === 'ready' && input.alreadyFaulted === true && chosen.kind !== undefined) {
    await append({
      at: now,
      kind: 'runner.probed',
      faults: (input.runnerFaults ?? []).filter((fault) => fault.runner !== chosen.kind),
      origin,
      causedBy: null,
    })
    return observation
  }
  if (readiness.kind !== 'ready') {
    const detail = `${chosen.kind ?? 'selected harness'} pane is ${readiness.kind}`
    return { kind: 'fault', detail }
  }
  await settleReadyPaneInLimitedPool(input, observation)
  return observation
}

/** The screen reader's name for a task kind's harness; Claude's task kind is `claude`. */
function harnessOf(kind: ChosenAgent['kind']): HarnessAdapterName | null {
  if (kind === undefined) return null
  return kind === 'claude' ? 'claude-code' : kind
}

/** Claude Code's limit menu is a numbered `choice` to its adapter; the screen reader names it a limit. */
function readinessOf(adapter: IntegrationAdapter, screen: ClassifiedScreen | null, text: string): AdapterReadiness {
  return screen?.class === 'usage-limit' ? { kind: 'usage-limit', retryFace: screen.retryFace } : adapter.readiness(text)
}

function classifiedFor(kind: ChosenAgent['kind'], text: string): ClassifiedScreen | null {
  const harness = harnessOf(kind)
  return harness === null ? null : classifyScreen(harness, text)
}

/* ------------------------------------------------------------ usage limits -- */

/** A pane prints its reset to the minute, and the window opens at some second inside that minute. */
const RESET_GRACE = mins(1)
/** How long a pane may go on showing the old limit line after its `continue` was sent. */
const REPAINT_GRACE = mins(2)
/** The first wait when nothing names the reset. It doubles each time, up to the cap. */
const UNKNOWN_RESET_WAIT = mins(5)
const UNKNOWN_RESET_CAP = mins(60)
/** A row on a limited pool is taken to be limited too once its pane has been still this long. */
const STILL_ON_A_LIMIT = mins(2)

type LimitHold = NonNullable<RunState['limited']>[number]

const poolOf = (input: ObserveTask): string =>
  input.pool ?? poolFor(input.chosen, input.chosen.kind ?? input.state.taskKind ?? 'claude')

const holdsOf = (input: ObserveTask): readonly LimitHold[] =>
  holdsOnPool(input.state.limited, input.task.id, poolOf(input))

const latestHold = (input: ObserveTask): LimitHold | null =>
  holdsOf(input).reduce<LimitHold | null>((best, hold) => (best === null || hold.until > best.until ? hold : best), null)

/** The task's latest usage-limit hold has passed and still owes its `continue`: the reset came. */
function limitHasPassed(input: ObserveTask): boolean {
  const latest = latestHold(input)
  return latest !== null && latest.owed && latest.until <= input.now
}

/** Whether a limit is why this row's pane is gone: its own hold still stands or is owed, or its pool is shut. */
function limitStopped(input: ObserveTask): boolean {
  const latest = latestHold(input)
  if (latest !== null && (latest.owed || latest.until > input.now)) return true
  return poolLimitedUntil(poolOf(input), input.state, input.now) !== null
}

/**
 * **Hold a pane that shows a usage limit.** True while the hold stands, or when
 * this writes one. False when the reset has come and the row is owed its
 * `continue`, or has just been sent it.
 *
 * The reset is the line's own, then the meter's. With neither, the hold is a
 * wait: five minutes, doubling to an hour, and the meter is read again at the end
 * of each before anything is sent to the pane.
 */
async function holdForLimit(input: ObserveTask, face: string | null, screen: string): Promise<boolean> {
  const { now, state } = input
  const latest = latestHold(input)
  if (latest !== null && latest.until > now) return true
  const named = face === null ? null : limitResetOf(face, now, state.zone)
  if (latest !== null && named === null) {
    if (latest.owed && latest.guessed !== true) return false
    if (!latest.owed && latest.continuedAt !== undefined && now - latest.continuedAt < REPAINT_GRACE) return false
  }
  let resets = named
  let spent = true
  if (resets === null) {
    const meter = await readMeter(input)
    resets = meter?.resetsAt != null && meter.spent && meter.resetsAt > now ? meter.resetsAt : null
    spent = meter?.spent ?? false
  }
  // The wait is over and the meter no longer says the pool is spent: send the `continue` and see.
  if (resets === null && latest?.owed === true && !spent) return false
  await recordLimit(input, screen, resets)
  return true
}

/**
 * A pane can close on a limit before any pane of its pool is seen showing one.
 * The meter is asked before the row is abandoned, and a spent pool is held here
 * as a limit line would hold it.
 */
async function meterSaysSpent(input: ObserveTask): Promise<boolean> {
  const meter = await readMeter(input)
  if (meter?.spent !== true) return false
  const resets = meter.resetsAt !== null && meter.resetsAt > input.now ? meter.resetsAt : null
  await recordLimit(input, 'The pane closed, and the meter says its pool is spent.', resets)
  return true
}

async function readMeter(input: ObserveTask): Promise<LimitReading | null> {
  try { return await input.readLimit?.(poolOf(input), input.chosen.kind) ?? null } catch { return null }
}

async function recordLimit(input: ObserveTask, screen: string, resets: Instant | null): Promise<void> {
  const { now } = input
  const guesses = holdsOf(input).length - 1 - holdsOf(input).findLastIndex((hold) => hold.guessed !== true)
  const wait = Math.min(UNKNOWN_RESET_WAIT * 2 ** guesses, UNKNOWN_RESET_CAP)
  const until = resets === null ? addTo(now, millis(wait)) : addTo(resets, RESET_GRACE)
  await input.append({
    at: now, kind: 'task.limited', task: input.task.id, pane: input.pane,
    resets: resets ?? until, until, detail: screen, pool: poolOf(input),
    ...(resets === null ? { guessed: true as const } : {}),
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  })
}

/**
 * **A pane that shows no limit line, on a pool that is shut.** Two cases:
 *
 * - It is held and running a turn, so the limit lifted early and the pool opens.
 * - It has stood still. A pane scrolled away from its last line shows no limit,
 *   and on 12 December 2026 two such rows were nudged and abandoned as quiet. It
 *   is held with its pool, and continued at the reset.
 */
async function settleReadyPaneInLimitedPool(
  input: ObserveTask, observation: Extract<PaneObservation, { readonly kind: 'open' }>,
): Promise<void> {
  const { now, state, task } = input
  const latest = latestHold(input)
  if (latest !== null && (latest.until > now || latest.owed)) {
    if (observation.working !== true) return
    await input.append({
      at: now, kind: 'task.limit_lifted', task: task.id, pool: poolOf(input),
      origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
    })
    return
  }
  const hold = activePoolLimitHold(poolLimitHolds(poolOf(input), state), now)
  if (hold === undefined || observation.working === true) return
  const row = state.running.find((running) => running.task.id === task.id)
  if (row === undefined) return
  const moved = Math.max(Number(row.since), Number(lastSignalOf(state, task.id)?.at ?? row.since))
  if (now - moved < STILL_ON_A_LIMIT) return
  await input.append({
    at: now, kind: 'task.limited', task: task.id, pane: input.pane,
    resets: hold.resetAt ?? hold.until, until: hold.until,
    ...(hold.resetAt === undefined ? { guessed: true as const } : {}),
    detail: observation.screen, pool: poolOf(input),
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  })
}

/** Close what is left of the pane, free the row's slot and locks, and leave the row startable. */
export async function returnToQueue(
  input: Pick<ObserveTask, 'task' | 'pane' | 'state' | 'now' | 'append' | 'cleanupTask'>,
): Promise<void> {
  const { task, pane, state, now, append } = input
  const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const
  const cleanupError = await cleanUp(input.cleanupTask, task.id, pane)
  await append({ at: now, kind: 'task.limit_requeued', task: task.id, pane, origin, causedBy: null })
  await releaseLocksOf(task.id, state, now, append)
  if (cleanupError !== null) await recordCleanupFault(task.id, cleanupError, now, append)
}

/**
 * **The screen reader's turn** (FM-PM-02, FM-PM-03, FM-US-05). A pane at a dialog the table answers
 * gets its keys; one at a screen nobody may answer for the person stops, its slot freed and its
 * screen kept; a usage-limit menu whose reset has passed is closed, and the `continue` the hold owes
 * follows from `decide`. `null` hands the pane to the readiness checks after it.
 */
async function actOnWaitingScreen(input: ObserveTask, screen: ClassifiedScreen): Promise<PaneObservation | null> {
  const key = String(input.task.id)
  const { step, memory } = paneStep(screen, { room: limitHasPassed(input) }, input.paneMemory?.get(key) ?? null)
  if (memory === null) input.paneMemory?.delete(key)
  else input.paneMemory?.set(key, memory)
  switch (step.kind) {
    case 'none':
    case 'hold':
      return null
    case 'wait':
      return { kind: 'open', screen: screen.screen }
    case 'keys':
    case 'resume':
      await pressKeys(input, screen, step)
      return { kind: 'open', screen: screen.screen }
    case 'stop':
      // A dialog nobody may answer is no harness fault: the row stops, and the run goes on.
      await stopRow(input, screen, step.reason, 'pane-closed')
      return { kind: 'closed' }
  }
}

async function pressKeys(
  input: ObserveTask,
  screen: ClassifiedScreen,
  step: Extract<PaneStep, { readonly kind: 'keys' | 'resume' }>,
): Promise<void> {
  if (step.keys.length === 0) return
  const { task, now } = input
  try {
    if (input.sendKeys === undefined) throw new Error('this daemon has no way to press keys in a pane')
    await input.sendKeys(String(task.id), step.keys)
  } catch (error) {
    await input.append({
      at: now, kind: 'daemon.fault_observed', operation: 'screen answer', task: task.id,
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }
  await input.append({
    at: now, kind: 'pane.screen_acted', task: task.id, pane: input.pane, class: screen.class, rule: screen.rule,
    action: step.kind, keys: step.keys, why: step.why, screen: screen.screen,
  })
}

/** Record the screen and why, then abandon the task: its pane closes and its slot and locks go. */
async function stopRow(input: ObserveTask, screen: ClassifiedScreen, why: string, abandon: AbandonReason): Promise<void> {
  const { task, now, append, pane } = input
  await append({
    at: now, kind: 'pane.screen_acted', task: task.id, pane, class: screen.class, rule: screen.rule,
    action: 'stop', keys: [], why, screen: screen.screen,
  })
  await abandonTask({
    task: task.id, pane, state: input.state, why: abandon, lastSignal: { kind: 'went-working', at: now }, now, append,
    ...(input.cleanupTask === undefined ? {} : { cleanupTask: input.cleanupTask }),
  })
}

/**
 * **One read before the brief goes in** (FM-PM-02). A trust prompt would take the brief as its
 * answer, and trust is granted before a start, never at the pane: the row stops with its folder
 * named, and no prompt is sent. A blocked pane is left open and its wait is recorded.
 */
async function stoppedBeforePrompt(input: ObserveTask): Promise<boolean> {
  let observation: PaneObservation
  try { observation = await input.observePane(input.pane, String(input.task.id)) } catch { return false }
  if (observation.kind !== 'open') return false
  if (observation.blocked !== undefined) {
    await input.paneObserved?.(observation, input.pane)
    return true
  }
  const screen = classifiedFor(input.chosen.kind, observation.screen)
  if (screen?.class !== 'trust') return false
  const action = actOnScreen(screen, { room: false })
  const reason = action.kind === 'stop' ? action.reason : screen.detail
  await stopRow(input, screen, `${reason}; the brief was not sent into it (folder ${String(input.task.cwd)})`, 'prompt-never-landed')
  return true
}
