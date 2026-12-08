import type { AdapterReadiness, AdapterStartRequest, IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import type { AbandonReason, EventDraft, Fault, RunState, Signal, Task, TaskId } from '../../../packages/deciding/src/index.js'
import { WINDOW_LENGTH, WINDOW_SLACK, addTo, clockFace, parseClockFace, paneId, plusDuration, resolveFace, ruleId } from '../../../packages/deciding/src/index.js'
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
import type { HarnessAdapterName } from '../../../packages/deciding/src/adapters/harness.js'

export type PaneObservation =
  | { readonly kind: 'closed' }
  | { readonly kind: 'open'; readonly screen: string; readonly working?: boolean }
  | { readonly kind: 'fault'; readonly detail: string }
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
  readonly chainIndex?: number
  readonly attempt?: number
  readonly cleanupTask?: (task: string, pane?: ReturnType<typeof paneId>) => Promise<void>
  readonly waitedSeconds?: number
  readonly runnerFaults?: readonly { readonly runner: string; readonly fault: RunnerFaultName }[]
  readonly append: (event: EventDraft) => Promise<unknown>
  readonly sendPrompt: (name: string, prompt: string) => Promise<void>
  /** The whole prompt the task starts with (`taskPromptText`); absent, the row's brief and its fragments. */
  readonly taskPrompt?: (brief: string, reader: FragmentReader, task: string) => Promise<string>
  readonly observePane: (pane: ReturnType<typeof paneId>, task?: string) => Promise<PaneObservation>
  /** Presses keys in the task's pane: the screen reader's answer to a dialog it knows. */
  readonly sendKeys?: (name: string, keys: readonly string[]) => Promise<void>
  /** What the last read of each task's pane saw, by task id. The daemon keeps one map across ticks. */
  readonly paneMemory?: Map<string, PaneMemory>
}

export type ObserveTask = Omit<StartAndObserveTask, 'sendPrompt'> & {
  readonly pane: ReturnType<typeof paneId>
  readonly alreadyFaulted?: boolean
  readonly standingFault?: Fault
  readonly alreadyLimited?: boolean
  /** Reads the task's sentinel again; true when it now counts the task finished. */
  readonly rereadSentinel?: (task: Task['id']) => Promise<boolean>
}

/** Start the selected adapter with the row's brief, then turn its pane reading into an event. */
export async function startAndObserveTask(input: StartAndObserveTask): Promise<void> {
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

  try {
    const grounding = groundedNotice(input.state)
    const reader: FragmentReader = { ...(chosen.kind === undefined ? {} : { agentKind: chosen.kind }), ...(task.fragments === undefined ? {} : { declared: task.fragments }) }
    const brief = input.taskPrompt === undefined ? taskBriefText(task.brief, reader) : await input.taskPrompt(task.brief, reader, String(task.id))
    await input.sendPrompt(String(task.id), grounding === null ? brief : `${grounding}\n\n${brief}`)
  } catch (error) {
    await append({
      at: now,
      kind: 'fault.raised',
      fault: { kind: 'harness-unreachable', detail: `task prompt was not accepted: ${error instanceof Error ? error.message : String(error)}` },
    })
    return
  }

  await observeTask({ ...input, pane })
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
  let cleanupError: unknown = null
  try {
    await input.cleanupTask?.(String(task), input.pane)
  } catch (error) {
    cleanupError = error
  }
  await append({ at: input.now, kind: 'task.abandoned', task, why: input.why, lastSignal: input.lastSignal, origin, causedBy: null })
  for (const hold of state.locks.filter((lock) => lock.by === task && lock.run === undefined)) {
    await append({ at: input.now, kind: 'lock.released', lock: hold.lock, task, origin, causedBy: null })
  }
  if (cleanupError !== null) {
    await append({
      at: input.now, kind: 'daemon.fault_observed', operation: 'abandoned task cleanup', task,
      message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    })
  }
}

/** Read a started pane and append the recovery evidence for a close or named fault. */
export async function observeTask(input: ObserveTask): Promise<PaneObservation> {
  const { task, chosen, adapter, now, append, pane } = input
  const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const
  let observation: PaneObservation
  try {
    observation = await input.observePane(pane, String(task.id))
  } catch (error) {
    observation = { kind: 'fault', detail: error instanceof Error ? error.message : String(error) }
  }
  if (observation.kind === 'unknown') return observation
  if (observation.kind === 'closed') {
    // An agent that writes its sentinel and exits is finished, not abandoned.
    if (await input.rereadSentinel?.(task.id)) return observation
    await abandonTask({
      task: task.id, pane, state: input.state, why: 'pane-closed', lastSignal: { kind: 'went-working', at: now },
      now, append, ...(input.cleanupTask === undefined ? {} : { cleanupTask: input.cleanupTask }),
    })
    return observation
  }
  if (observation.kind === 'fault') {
    await raiseHarnessFault(input, observation.detail)
    return observation
  }

  const screen = classifiedFor(chosen.kind, observation.screen)
  const acted = screen === null ? null : await actOnWaitingScreen(input, screen)
  if (acted !== null) return acted
  const readiness = readinessOf(adapter, screen, observation.screen)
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
  let held = input.alreadyLimited === true
  if (readiness.kind === 'usage-limit' && input.alreadyLimited !== true) {
    const resets = limitResetsAt(readiness.retryFace, input.state.zone, now)
    if (resets !== null && resets > now) {
      held = true
      await append({
        at: now,
        kind: 'task.limited',
        task: task.id,
        pane,
        resets,
        until: addTo(resets, WINDOW_SLACK),
        detail: observation.screen,
        origin,
        causedBy: null,
      })
    }
  }
  if (readiness.kind === 'usage-limit') {
    const fault = faultForRunner(chosen.kind)
    if (fault !== null && input.alreadyFaulted !== true) {
      await append({
        at: now,
        kind: 'runner.probed',
        faults: [
          ...(input.runnerFaults ?? []).filter((existing) => existing.runner !== chosen.kind),
          { runner: chosen.kind ?? 'unknown', fault },
        ],
        origin,
        causedBy: null,
      })
      return observation
    }
  }
  // A pane held at its usage limit waits for the reset; it is no fault, and nobody is paged (FM-US-05).
  if (readiness.kind === 'usage-limit' && held) return { kind: 'fault', detail: `${chosen.kind ?? 'selected harness'} pane is held at its usage limit` }
  if (readiness.kind !== 'ready' && !(readiness.kind === 'usage-limit' && input.alreadyFaulted === true)) {
    const detail = `${chosen.kind ?? 'selected harness'} pane is ${readiness.kind}`
    await raiseHarnessFault(input, detail)
    return { kind: 'fault', detail }
  }
  if (readiness.kind === 'usage-limit') return { kind: 'fault', detail: 'selected harness pane is usage-limit' }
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

/** The task's latest usage-limit hold has passed and still owes its `continue`: the reset came. */
function limitHasPassed(input: ObserveTask): boolean {
  const latest = (input.state.limited ?? [])
    .filter((hold) => hold.task === input.task.id)
    .reduce<{ readonly until: Instant; readonly owed: boolean } | null>(
      (best, hold) => (best === null || hold.until > best.until ? hold : best), null)
  return latest !== null && latest.owed && latest.until <= input.now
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
 * named, and no prompt is sent. Any other screen goes on to the prompt as before.
 */
async function stoppedBeforePrompt(input: ObserveTask): Promise<boolean> {
  let observation: PaneObservation
  try { observation = await input.observePane(input.pane, String(input.task.id)) } catch { return false }
  if (observation.kind !== 'open') return false
  const screen = classifiedFor(input.chosen.kind, observation.screen)
  if (screen?.class !== 'trust') return false
  const action = actOnScreen(screen, { room: false })
  const reason = action.kind === 'stop' ? action.reason : screen.detail
  await stopRow(input, screen, `${reason}; the brief was not sent into it (folder ${String(input.task.cwd)})`, 'prompt-never-landed')
  return true
}

/** Resolve a harness retry face in the run's zone, holding an unreadable face for one window. */
function limitResetsAt(face: string | null, zone: RunState['zone'], now: Instant): Instant | null {
  const horizon = plusDuration(WINDOW_LENGTH, WINDOW_SLACK)
  if (face === null || parseClockFace(clockFace(face)) === null) return addTo(now, WINDOW_LENGTH)
  const resets = resolveFace(clockFace(face), now, zone)
  return resets - now > horizon ? null : resets
}

async function raiseHarnessFault(input: ObserveTask, detail: string): Promise<void> {
  if (input.standingFault?.kind === 'harness-unreachable' && input.standingFault.detail === detail) return
  await input.append({
    at: input.now,
    kind: 'fault.raised',
    fault: { kind: 'harness-unreachable', detail },
  })
}

function faultForRunner(kind: ChosenAgent['kind']): RunnerFaultName | null {
  switch (kind) {
    case 'codex': return 'codex-usage-limit'
    case 'pi': return 'pi-not-answering'
    default: return null
  }
}
