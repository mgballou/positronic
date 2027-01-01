import { stat } from 'node:fs/promises'

import { pinnedChainFor } from '../../../packages/deciding/src/index.js'
import type { Decided, Dollars, Event, EventDraft, Fault, Instant, PaneId, RunState, Signal, Task, TaskAgentKind } from '../../../packages/deciding/src/index.js'
import type { Observation } from '../../../packages/deciding/src/supervision.js'
import type { RecoveryState } from '../../../packages/deciding/src/autonomy.js'
import { currentPaneWait, observePaneWait } from '../../../packages/deciding/src/blocked-pane.js'
import { measuredDollars } from '../../../packages/deciding/src/calibrate.js'
import { lastSignalOf, spendFor } from '../../../packages/deciding/src/event.js'
import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { instant, mins, ruleId, taskId } from '../../../packages/deciding/src/primitives.js'
import type { RoutingSelection } from '../../../packages/deciding/src/routing.js'
import { RELEASE_ROUTING_TABLE, poolAgentFor, poolFor } from '../../../packages/deciding/src/task-agent.js'
import { selectRoute, stepUp } from '../../../packages/deciding/src/routing.js'
import type { ChosenAgent } from '../../../packages/deciding/src/task-agent.js'
import { groundedNotice, promptFor, render } from '../../../packages/deciding/src/prompt.js'
import { activeTimeSince, isGrounded } from '../../../packages/deciding/src/max-life.js'
import { completionOf, holdsOnPool, quietOf } from '../../../packages/deciding/src/completion.js'
import { exhaustedRowPrompt, rowPromptDue } from '../../../packages/deciding/src/row-prompt-retry.js'
import type { RowPrompt } from '../../../packages/deciding/src/row-prompt-retry.js'
import { abandonTask, observeTask, renderStartPrompt, returnToQueue, startAndObserveTask } from './supervise.js'
import { RowChanges } from './changed-files.js'
import { modelServerLock } from './model-server.js'
import { holdForServer, reconcileRowLocks, releaseRowLock, settleRowLockAfterStart, takeRowLock, takeServerLock } from './row-locks.js'
import type { PaneObservation, StartAndObserveTask } from './supervise.js'
import { REFUSED_START_HOLD, refusedStartRecovery } from './start-failures.js'
import type { StartFailureState } from './start-failures.js'
import { stopSpentRow } from './review-rounds.js'
import { liveObservation, superviseLiveRow } from '../../../packages/runtime/src/supervision.js'
import type { StepUpRoute } from '../../../packages/runtime/src/supervision.js'
import type { AutonomyContext } from '../../../packages/deciding/src/autonomy.js'
import type { IntegrationBillingKind } from '../../../packages/deciding/src/lane-budget.js'
import type { PromptKind, PromptSlots } from '../../../packages/deciding/src/prompt.js'
import { sendPromptOnce } from './send-prompt.js'
import type { PromptCause, PromptOutcome } from './send-prompt.js'
import type { PaneMemory } from '../../../packages/deciding/src/screens/index.js'

/** How long an idle row whose pane changed gets to act on one ask. */
const ASK_SPAN = mins(2)
/** An agent still at work this long after an ask is doing more than answering it. */
const ANSWER_SPAN = mins(1)
const SUPERVISION_ORIGIN = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const

/** Match the rendered asks even when a terminal wraps in the middle of a word. */
function questionEchoes(task: Task['id']): RegExp {
  const text = (['status-check', 'approach-change'] as const).map(prompt =>
    Array.from(render(promptFor(prompt), { task: String(task) }).body.replace(/\s/g, ''))
      .map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'))
  return new RegExp(`^[ \t]*(?:[›❯>][ \t]*)?(?:${text.join('|')})[ \t]*`, 'gm')
}

type ProgressEvent = Extract<EventDraft, { kind: 'progress.seen' }>

type RowSupervision = {
  observations: Observation[]
  state: RecoveryState
  progressSignalsThrough: number
  /** Whether a baseline screen has already been observed in this daemon process. */
  lastScreen?: string
  lastWorkScreen?: string
  readonly questionEchoes: RegExp
  changes?: RowChanges
  backstopped?: boolean
  /** The stage the row reached and when it last got an ask. Cleared on verified work. */
  asked?: { readonly at: number; readonly stage: RecoveryState['stage'] }
  checkpoint?: string | null
  /** The routed chain and where the row stands on it; absent when the route did not choose its model. */
  route?: StepUpRoute
}

export type DaemonTaskRuntime = {
  readonly adapters: Partial<Record<TaskAgentKind, IntegrationAdapter>>
  readonly now: () => number
  readonly replay: () => Promise<RunState>
  readonly append: (event: EventDraft) => Promise<unknown>
  /** The run's log, from which a reopened run reads where a row's supervision stood. */
  readonly events?: () => Promise<readonly Event[]>
  readonly retryIdleNotices?: (state: RunState) => Promise<void>
  /** Logs and sends the owner's one notice that a row prompt exhausted delivery attempts. */
  readonly reportRefusedRow?: (task: Task['id'], pane: PaneId, prompt: RowPrompt, detail: string) => Promise<void>
  readonly sendPrompt: (name: string, prompt: string) => Promise<void>
  readonly observePane: (pane: PaneId, task?: string) => Promise<PaneObservation>
  /** Presses keys in a task's pane, for the screen reader's answers (FM-PM-03). */
  readonly sendKeys?: (name: string, keys: readonly string[]) => Promise<void>
  /** What the last read of each running task's pane saw, kept across ticks for the screen reader. */
  readonly screens?: Map<string, PaneMemory>
  /** Running panes whose last observation could not verify that they can take input. */
  readonly paneFaults: Map<PaneId, string>
  /** Checks Herdr's agent list for a late pane before a refused-start row is held or abandoned. */
  readonly hasTaskPane?: (task: string) => Promise<boolean>
  /** With several agent hosts: pick one for the runner this start selected, or hold the row and return false. */
  readonly placeTask?: (task: Task, state: RunState, runner: { readonly agent: ChosenAgent; readonly pool: string }, prompt: string) => Promise<string | false>
  /** True while the task's host is not answering, so it is neither nudged nor abandoned for silence. */
  readonly hostUnknown?: (task: string) => Promise<boolean>
  /** True while the task's agent edits a checkout on another machine, so no local folder is read for its progress. */
  readonly runsElsewhere?: (task: string) => Promise<boolean>
  /** Asks a pool's meter about a usage limit whose pane names no reset. */
  readonly readLimit?: StartAndObserveTask['readLimit']
  /** Folds any new sentinel, so a closed pane is read for its finish first. */
  readonly readSentinels?: () => Promise<RunState>
  readonly startFailureState?: () => Promise<StartFailureState>
  readonly wakePrompt?: (prompt: PromptKind) => Promise<void>
  readonly cleanupTask?: (task: string, pane?: PaneId, confirmClosed?: (pane: PaneId) => void) => Promise<void>
  readonly reportUnconfirmedPane?: (task: Task['id'], message: string) => Promise<void>
  readonly reportUnconfirmedClose?: (task: Task['id'], message: string) => Promise<void>
  /** The instance root whose `var` an agy task may write. */
  readonly agentRepo?: string
  readonly stateDir?: string
  /** Builds a task's starting prompt from the instance's `prompts` and its brief file. */
  readonly taskPrompt?: StartAndObserveTask['taskPrompt']
  readonly supervision: Map<string, RowSupervision>
  readonly rowProgress?: (task: Task['id'], since: number) => Promise<readonly Extract<EventDraft, { kind: 'progress.seen' }>[]>
  /** `supervision.fable.enabled` from the instance config. Absent means off: Fable is never chosen by accident. */
  readonly fableEnabled?: boolean
  readonly autonomy: AutonomyContext
  readonly billingKinds?: Readonly<Record<string, IntegrationBillingKind>>
  readonly liveDollars?: (task: Task['id'], pane: PaneId, runner: string, at: Instant) => Promise<Dollars | null>
  /** Told each open pane this tick and whether herdr says it is working; the usage meter reads it. */
  readonly paneSeen?: (pane: PaneId, working: boolean) => void
}

async function endSpentRow(state: RunState, row: RunState['running'][number], runtime: DaemonTaskRuntime) {
  const { id } = row.task
  const now = instant(runtime.now())
  if (isGrounded(state) || activeTimeSince(row.since, state, now) < row.task.minutes) return 'unspent' as const
  const result = await stopSpentRow({
    folder: runtime.agentRepo, state, row, now, append: runtime.append,
    finished: async () => (await runtime.readSentinels?.())?.world.finished.includes(id) === true,
    paneStopped: async (candidates, confirmed) => {
      const panes = new Set(candidates)
      if (confirmed === undefined) {
        if (await runtime.hasTaskPane?.(String(id)) === true) return false
        panes.add(row.pane)
      }
      for (const pane of panes) {
        if (pane === confirmed) continue
        if ((await runtime.observePane(pane)).kind !== 'closed') return false
      }
      return true
    },
    ...(runtime.events === undefined ? {} : { events: runtime.events }),
    ...(runtime.reportUnconfirmedClose === undefined ? {} : { reportUnconfirmed: runtime.reportUnconfirmedClose }),
    ...(runtime.cleanupTask === undefined ? {} : { cleanupTask: runtime.cleanupTask }),
  })
  if (result === 'ended') await releaseRowLock(runtime, id)
  return result
}

async function endSpentRows(state: RunState, runtime: DaemonTaskRuntime) {
  const pending = new Set<Task['id']>()
  let current = state
  for (const row of state.running) {
    const result = await endSpentRow(current, row, runtime)
    if (result === 'pending') pending.add(row.task.id)
    if (result === 'ended') current = await runtime.replay()
  }
  return { current, pending }
}

export async function observeRunningTasks(state: RunState, runtime: DaemonTaskRuntime): Promise<RunState> {
  // Before `decide` reads the tick: a lock whose row ended is gone, and one another run let go is free again.
  await reconcileRowLocks(runtime)
  const runningPanes = new Set(state.running.map((row) => row.pane))
  for (const pane of runtime.paneFaults.keys()) {
    if (!runningPanes.has(pane)) runtime.paneFaults.delete(pane)
  }
  const { current: afterStops, pending } = await endSpentRows(state, runtime)
  let current = afterStops
  for (const active of state.running) {
    if (pending.has(active.task.id) || !current.running.some((row) => row.task.id === active.task.id)) continue
    const selected = chosenAgentAt(active.task, current, active.chainIndex ?? 0)
    const kind = selected.kind ?? taskAgentKind(current.taskKind)
    const adapter = runtime.adapters[kind]
    if (adapter === undefined) continue
    const alreadyFaulted = current.runnerFaults?.some((fault) => fault.runner === kind) ?? false
    const paneObservation = await observeTask({
      task: active.task,
      state: current,
      chosen: { ...selected, kind },
      adapter,
      pane: active.pane,
      now: instant(runtime.now()),
      alreadyFaulted,
      ...(active.pool === undefined ? {} : { pool: active.pool }),
      ...(runtime.readLimit === undefined ? {} : { readLimit: runtime.readLimit }),
      ...(current.runnerFaults === undefined ? {} : { runnerFaults: current.runnerFaults }),
      ...(runtime.cleanupTask === undefined ? {} : { cleanupTask: runtime.cleanupTask }),
      append: runtime.append,
      observePane: runtime.observePane,
      paneObserved: (observation) => recordPaneWait(active, observation, runtime),
      ...screenReader(runtime),
      ...(runtime.readSentinels === undefined ? {} : {
        rereadSentinel: async (id: Task['id']) => (await runtime.readSentinels!()).world.finished.includes(id),
      }),
    })
    await rememberPaneFault(runtime, active.task.id, active.pane, paneObservation)
    if (paneObservation.kind === 'fault' && paneObservation.unconfirmedPane) {
      await reportUnconfirmedPane(runtime, active.task.id, paneObservation.detail)
    }
    current = await runtime.replay()
    // Put back in the queue by a limit: its next pane is judged from the start.
    if (!current.started.includes(active.task.id)) runtime.supervision.delete(String(active.task.id))
    // A row held at a limit is not stalled: nothing asks it for a status it cannot give until the reset.
    const held = holdsOnPool(current.limited, active.task.id, active.pool).some((hold) => hold.until > runtime.now())
    if (paneObservation.kind === 'open') runtime.paneSeen?.(active.pane, paneObservation.working === true)
    if (paneObservation.kind === 'open' && paneObservation.blocked === undefined && !held) {
      const pool = chosenAgentAt(active.task, current, active.chainIndex ?? 0).pool
      const billingKind = pool === undefined ? undefined : runtime.billingKinds?.[pool]
      const lane: 'subscription' | 'prepaid' | 'credits' = billingKind === 'prepaid' || billingKind === 'credits'
        ? billingKind : 'subscription'
      const autonomy: AutonomyContext = billingKind === undefined
        ? runtime.autonomy
        : { ...runtime.autonomy, lane }
      await recordRowObservation(active, current, paneObservation, runtime, autonomy, adapter)
      current = await runtime.replay()
    }
  }
  await runtime.retryIdleNotices?.(current)
  return current
}

async function recordPaneWait(
  row: RunState['running'][number], observation: PaneObservation, runtime: DaemonTaskRuntime,
) {
  const status = observation.kind === 'open' ? observation.blocked ?? (observation.working === undefined ? undefined : false)
    : observation.kind === 'closed' ? false : undefined
  if (runtime.events === undefined) return false
  const at = instant(runtime.now())
  const wait = currentPaneWait(await runtime.events(), row)
  const event = observePaneWait(row, wait, status, at)
  if (event !== null) await runtime.append(event)
  return status === undefined && wait !== undefined
}

async function paneIsBlocked(runtime: DaemonTaskRuntime, row: RunState['running'][number]): Promise<boolean> {
  return runtime.events !== undefined && currentPaneWait(await runtime.events(), row) !== undefined
}

async function recordRowObservation(
  active: RunState['running'][number],
  current: RunState,
  paneObservation: Extract<PaneObservation, { kind: 'open' }>,
  runtime: DaemonTaskRuntime,
  autonomy: AutonomyContext,
  adapter: IntegrationAdapter,
): Promise<void> {
  let combinedAt: Instant | undefined
  const combine = active.task.stateFile === undefined ? async (output: ProgressEvent) => {
    combinedAt = instant(runtime.now())
    await runtime.append({ ...output, at: combinedAt, outputAt: output.at })
  } : undefined
  const painted = await superviseObservedRow(
    active.task, active.since, current, paneObservation.screen, runtime, autonomy, paneObservation.working, combine,
  ).catch((error: unknown) => {
    runtime.supervision.delete(String(active.task.id))
    throw error
  })
  const observedAt = combinedAt ?? instant(runtime.now())
  const changedAt = await checkpointChange(active, runtime, current, observedAt)
  if (changedAt !== null) {
    await runtime.append({
      at: observedAt, kind: 'signal.seen', task: active.task.id,
      signal: { kind: 'file-changed', at: changedAt },
    })
  }
  if (painted && combinedAt === undefined) {
    await runtime.append({
      at: observedAt, kind: 'signal.seen', task: active.task.id,
      signal: { kind: 'pane-painted', at: observedAt },
    })
  } else if (!painted && paneObservation.working === true && shouldRecordWorking(current, active.task.id, active.since, Number(observedAt))) {
    await runtime.append({
      at: observedAt, kind: 'signal.seen', task: active.task.id,
      signal: { kind: 'went-working', at: observedAt },
    })
  }
  const command = adapter.backgroundCommand?.(paneObservation.screen) ?? null
  if (command !== null && shouldRecordBackground(current, active.task.id, Number(observedAt))) {
    await runtime.append({
      at: observedAt, kind: 'task.background_seen', task: active.task.id, evidence: command,
      origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
    })
  }
}

// Only sample metadata. Never put checkpoint contents into the run log.
async function checkpointChange(
  { task, since }: RunState['running'][number], runtime: DaemonTaskRuntime, state: RunState, now: Signal['at'],
): Promise<Signal['at'] | null> {
  const session = runtime.supervision.get(String(task.id))
  if (task.stateFile === undefined || session === undefined) return null
  const file = await stat(task.stateFile, { bigint: true }).catch(() => null)
  const stamp = file?.isFile() ? `${file.ino}:${file.size}:${file.mtimeNs}` : null
  const before = session.checkpoint
  session.checkpoint = stamp
  if (file === null || stamp === null || stamp === before) return null
  if (before !== undefined) return now

  // On restart credit work since the last observation at its actual time.
  // Repeated restarts must never refresh an unchanged checkpoint.
  const modified = Number(file.mtimeMs)
  if (modified <= since || modified > now || now - modified >= state.idleSpan) return null
  const last = lastSignalOf(state, task.id)
  return last !== null && last.at >= modified ? null : instant(modified)
}

async function reportUnconfirmedPane(runtime: DaemonTaskRuntime, task: Task['id'], detail: string): Promise<void> {
  if (runtime.reportUnconfirmedPane === undefined || runtime.events === undefined) return
  const history = await runtime.events()
  const lastStart = history.findLastIndex(event =>
    (event.kind === 'task.started' || event.kind === 'task.adopted') && event.task === task)
  if (history.slice(lastStart + 1).some(event => event.kind === 'prompt.putting' &&
    event.prompt === 'agent-blocked' && event.slots?.['unconfirmedTaskPane'] === String(task))) return
  await runtime.reportUnconfirmedPane(task, detail)
}

async function rememberPaneFault(
  runtime: DaemonTaskRuntime, task: Task['id'], pane: PaneId, observation: PaneObservation,
): Promise<void> {
  if (observation.kind !== 'fault') {
    runtime.paneFaults.delete(pane)
    return
  }
  if (runtime.paneFaults.get(pane) === observation.detail) return
  await runtime.append({
    at: instant(runtime.now()), kind: 'daemon.fault_observed', operation: 'pane observation',
    task, message: observation.detail,
  })
  runtime.paneFaults.set(pane, observation.detail)
}

/** The key sender and pane memory the screen reader needs, as far as this runtime has them. */
const screenReader = (runtime: DaemonTaskRuntime) => ({
  ...(runtime.sendKeys === undefined ? {} : { sendKeys: runtime.sendKeys }),
  ...(runtime.screens === undefined ? {} : { paneMemory: runtime.screens }),
})

/** How often one row's repeated evidence is written again. */
const recordEvery = (state: RunState): number =>
  Math.max(1, Math.min(60_000, Math.floor(Number(state.idleSpan) / 4)))

function shouldRecordBackground(state: RunState, task: Task['id'], now: number): boolean {
  const last = (state.background ?? []).find((seen) => seen.task === task)
  return last === undefined || now - Number(last.at) >= recordEvery(state)
}

function shouldRecordWorking(state: RunState, task: Task['id'], since: number, now: number): boolean {
  const lastSignalAt = Math.max(since, Number(lastSignalOf(state, task)?.at ?? since))
  const lastNudgeAt = (state.nudged ?? [])
    .filter((item) => item.task === task)
    .reduce((best, item) => Math.max(best, Number(item.at)), -1)
  if (lastNudgeAt >= lastSignalAt) return true
  return now - lastSignalAt >= recordEvery(state)
}

export async function superviseObservedRow(
  task: Task,
  since: number,
  state: RunState,
  screen: string,
  runtime: DaemonTaskRuntime,
  autonomy: AutonomyContext,
  working?: boolean,
  combineWithPaint?: (output: ProgressEvent) => Promise<void>,
): Promise<boolean> {
  const key = String(task.id)
  const session = runtime.supervision.get(key) ??
    newRowSupervision(task, state, runtime.fableEnabled === true, recoveryFrom(await runtime.events?.() ?? [], task.id))
  // Kept from the first look, whatever it finds: a row that a restart finds stuck would otherwise read the whole log again each tick.
  runtime.supervision.set(key, session)
  // A stuck row stops receiving staged prompts, but can still answer a nudge.
  // Supervision resets its observation window, so keep the paint baseline separately.
  const workScreen = screen.replace(session.questionEchoes, '').split('\n').map(line => line.trim()).filter(Boolean).join('\n')
  const baseline = session.lastScreen === undefined
  const painted = !baseline && (working === undefined ? session.lastWorkScreen !== workScreen : session.lastScreen !== screen)
  session.lastScreen = screen
  session.lastWorkScreen = workScreen
  const observed = working === undefined ? workScreen : screen
  if (session.backstopped) return painted
  const now = runtime.now()
  const folder = task.cwd ?? runtime.agentRepo
  const idle = Number(state.idleSpan)
  // Filesystem changes cannot identify the writer. Bound their influence by
  // the row start, so background activity and daemon restarts cannot extend it.
  const changes = folder === undefined || now - since >= 2 * idle || (baseline && now - since < idle / 4) || await runtime.runsElsewhere?.(key) === true
    ? undefined : await observeRowChanges(session, task, since, state, runtime, folder, now)
  if (session.state.stage === 4 && !changes?.advanced) return painted
  const held = isGrounded(state)
  const asked = session.asked
  const resumed = asked !== undefined && now - asked.at >= ANSWER_SPAN &&
    (working === true || (working === undefined && painted))
  if (resumed && !held) await recordResumed(runtime, task.id, session, instant(now))
  if (changes?.advanced || (resumed && !held)) {
    delete session.asked
    session.state = { ...session.state, stage: 0 }
  }
  const waiting = held || holdIdleStage(session, now)
  // An unchanged screen between edits is not another failed action. Still
  // evaluate the spending backstop on every tick.
  if (!waiting && (!changes?.recent || changes.advanced || painted || session.observations.length === 0)) {
    const previous = changes?.recent ? undefined : session.observations.at(-1)
    session.observations.push(liveObservation(observed, previous, activeTimeSince(instant(since), state, instant(now)) >= task.minutes, changes))
  }
  const active = state.running.find(row => row.task.id === task.id)
  const live = active === undefined ? null : await runtime.liveDollars?.(
    task.id, active.pane, chosenAgentAt(task, state, active.chainIndex ?? 0).kind ?? taskAgentKind(state.taskKind), instant(now),
  )
  // A lower bound at or above the prepaid ceiling triggers the backstop. Below it, the row continues.
  const dollarsSpent = runtime.liveDollars === undefined ? measuredDollars(spendFor(state, task.id)) : live ?? null
  const result = superviseLiveRow({
    context: autonomy,
    // A hold pauses the staged asks. Spending backstops still run.
    observations: held ? [] : session.observations,
    state: session.state,
    progressSignalsThrough: session.progressSignalsThrough,
    ...(session.route === undefined ? {} : { route: session.route }),
    ...(dollarsSpent === null ? {} : { backstop: {
      ...(autonomy.lane === 'prepaid' || autonomy.lane === 'credits' ? { prepaid: true } : {}),
      spent: dollarsSpent,
      rowDollarCeiling: Number(task.budget),
    } }),
    at: instant(now),
    origin: SUPERVISION_ORIGIN,
    causedBy: null,
    task: task.id,
    branch: String(task.cwd),
    lastStatus: null,
  })
  const decision = result.result.decision.kind
  const events = decision === 'task.stuck' && working !== true ? result.events.map(event =>
    event.kind === 'task.stuck' ? { ...event, lastStatus: screen.trimEnd().slice(-2_000) } : event) : result.events
  await recordSupervision(runtime, decision, events, painted && !changes?.advanced ? combineWithPaint : undefined)
  applySupervision(session, result, now)
  if (changes?.advanced) {
    // Persist the sampled versions before their idle signal so a restart
    // cannot repeat a credit whose signal already reached the log.
    session.changes?.remember(changes, now)
    await runtime.append({ at: instant(now), kind: 'signal.seen', task: task.id, signal: { kind: 'file-changed', at: instant(now) } })
  }
  if (!held && (decision === 'status-check' || decision === 'approach-change')) {
    await guardedSupervisionPrompt(runtime, task, key, decision)
  }
  return painted
}

async function recordResumed(runtime: DaemonTaskRuntime, task: Task['id'], session: RowSupervision, at: Instant) {
  await runtime.append({ at, kind: 'task.supervision_resumed', task, origin: SUPERVISION_ORIGIN, causedBy: null })
  session.observations = []
  session.progressSignalsThrough = 0
}

function applySupervision(session: RowSupervision, result: ReturnType<typeof superviseLiveRow>, now: number): void {
  session.state = result.result.state
  session.backstopped = result.result.decision.kind === 'backstop'
  if (result.route !== undefined && session.route !== undefined) session.route = { ...session.route, selection: result.route }
  session.progressSignalsThrough = result.progressSignalsThrough
  if (result.result.resetWindow) {
    session.observations = []
    session.progressSignalsThrough = 0
  }
  switch (result.result.decision.kind) {
    case 'status-check':
    case 'approach-change':
      session.asked = { at: now, stage: session.state.stage }
      break
    case 'model-step-up':
      if (session.asked !== undefined) session.asked = { ...session.asked, stage: 3 }
      break
    case 'task.stuck':
      delete session.asked
      break
  }
}

async function recordSupervision(
  runtime: DaemonTaskRuntime,
  decision: ReturnType<typeof superviseLiveRow>['result']['decision']['kind'],
  events: readonly EventDraft[],
  combineWithPaint: ((output: ProgressEvent) => Promise<void>) | undefined,
): Promise<void> {
  // Only adjacent writes can share a record. Keep the original ordering when
  // a prompt, checkpoint, or other evidence can arrive between them.
  const [output] = events
  if (combineWithPaint !== undefined && decision === 'moving' && events.length === 1 &&
      output?.kind === 'progress.seen' && output.signal.kind === 'new-output') {
    await combineWithPaint(output)
    return
  }
  for (const event of events) await runtime.append(event)
}

/** A quick reply may repaint the pane. Keep the stage until work resumes or the reply window ends. */
function holdIdleStage(session: RowSupervision, now: number): boolean {
  const { asked } = session
  if (asked === undefined) return false
  if (session.state.stage >= asked.stage) return false
  const waiting = now - asked.at < ASK_SPAN
  if (waiting) {
    session.observations = []
    session.progressSignalsThrough = 0
  } else session.state = { ...session.state, stage: asked.stage }
  return waiting
}

async function observeRowChanges(
  session: RowSupervision, task: Task, since: number, state: RunState,
  runtime: DaemonTaskRuntime, folder: string, now: number,
) {
  if (session.changes?.since !== since) {
    session.changes = new RowChanges(since, await runtime.rowProgress?.(task.id, since) ?? [])
  }
  const idle = Number(state.idleSpan)
  const otherFolders = state.running
    .filter((row) => row.task.id !== task.id)
    .flatMap((row) => {
      const other = row.task.cwd ?? runtime.agentRepo
      return other === undefined ? [] : [other]
    })
  return session.changes.observe(folder, runtime.stateDir, {
    since: Math.max(since, now - idle + 1), now, checkpoint: task.stateFile, otherFolders,
  }, idle)
}

/** `selection` after the step-ups the log says the row took, as far as today's config still allows them. */
function stepped(selection: RoutingSelection, steps: number, fableEnabled: boolean): RoutingSelection {
  try {
    return Array.from({ length: steps }).reduce<RoutingSelection>((at) => stepUp(at, RELEASE_ROUTING_TABLE, { fableEnabled }), selection)
  } catch { return selection }
}

type RowRecovery = { state: RecoveryState; prepaidBackstop: boolean; asked?: NonNullable<RowSupervision['asked']> }

/** Replay the decisions that spent asks and the work that replenished them. */
function recoveryFrom(events: readonly Event[], task: Task['id']): RowRecovery {
  let prepaidBackstop = false
  let stage: RecoveryState['stage'] = 0
  let stepUpsUsed = 0
  let asked: RowRecovery['asked']
  const reachAsk = (next: 1 | 2, at: Instant): void => {
    if (stage >= next) return
    stage = next
    asked = { at, stage }
  }
  for (const event of events) {
    if ((event.kind === 'task.started' || event.kind === 'task.adopted') && event.task === task) {
      stage = 0; stepUpsUsed = 0; prepaidBackstop = false; asked = undefined
    }
    if ('task' in event && event.task === task) {
      if (event.kind === 'task.status_asked') reachAsk(1, event.at)
      if (event.kind === 'task.approach_asked') reachAsk(2, event.at)
      if (event.kind === 'task.stepped_up') {
        stage = 3
        stepUpsUsed += 1
        if (asked !== undefined) asked = { ...asked, stage }
      }
      if (event.kind === 'task.stuck') {
        stage = 4
        asked = undefined
        if (event.evidence === 'prepaid-row-ceiling') prepaidBackstop = true
      }
      if (event.kind === 'task.supervision_resumed' || (event.kind === 'progress.seen' &&
        (event.signal.kind === 'new-diff-ground' || event.signal.kind === 'new-commit'))) {
        stage = 0
        asked = undefined
      }
    }
    if ((event.kind === 'prompt.sent' || event.kind === 'prompt.undelivered') && String(event.to) === String(task)) {
      if (event.prompt === 'status-check') reachAsk(1, event.at)
      if (event.prompt === 'approach-change') reachAsk(2, event.at)
    }
  }
  return { state: { stage, stepUpsUsed }, prepaidBackstop, ...(asked === undefined ? {} : { asked }) }
}

/**
 * A row's step-up chain exists only while the release table or the row's own
 * routing override chose the model it runs on, which its `routing.resolved`
 * record says. A row whose `agent`, class or the default chose the model has no
 * chain to climb: the table's chain would name models that row never ran on.
 */
function newRowSupervision(task: Task, state: RunState, fableEnabled: boolean, { state: recovery, prepaidBackstop, asked }: RowRecovery): RowSupervision {
  const session: RowSupervision = {
    observations: [], state: recovery, progressSignalsThrough: 0, backstopped: prepaidBackstop,
    questionEchoes: questionEchoes(task.id), ...(asked === undefined ? {} : { asked }),
  }
  const resolved = state.routing?.findLast((record) => record.task === task.id)
  if (task.workKind === undefined || resolved === undefined) return session
  if (resolved.source !== 'table' && resolved.source !== 'override') return session
  const selection = selectRoute({
    workKind: task.workKind,
    ...(task.routingOverride === undefined ? {} : { override: task.routingOverride }),
  }, RELEASE_ROUTING_TABLE)
  if (selection === undefined || selection.family !== resolved.model || selection.effort !== resolved.effort) return session
  session.route = {
    selection: stepped(selection, recovery.stepUpsUsed, fableEnabled), chain: selection.chain, table: RELEASE_ROUTING_TABLE, fableEnabled,
    ...(state.taskAgents?.blocked === undefined ? {} : { blocked: state.taskAgents.blocked }),
  }
  return session
}

export async function guardedSupervisionPrompt(
  runtime: DaemonTaskRuntime, task: Task, name: string, prompt: 'status-check' | 'approach-change' | 'wrap-up',
  slots: PromptSlots = { task: String(task.id) }, cause?: PromptCause,
): Promise<void> {
  const outcome = await sendTaskPrompt(runtime, prompt, name, slots, render(promptFor(prompt), slots).body, cause)
  if (outcome.kind === 'undelivered') {
    const { error } = outcome
    const message = errorText(error)
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code : undefined
    await runtime.append({
      at: instant(runtime.now()), kind: 'daemon.fault_observed', operation: 'supervision prompt',
      task: task.id, message, ...(code === undefined ? {} : { code }),
    })
  }
}

/** Runs last before a pane opens. `false` leaves the row queued and releases its lock. */
export type BeforeStart = (task: Task, host?: string) => Promise<boolean | void>

export async function dispatchStartTasks(
  decision: Decided,
  runtime: DaemonTaskRuntime,
  beforeStart?: BeforeStart,
  /** The agent host admission chose for each starting row, by task id. A row not in the map starts locally. */
  hosts?: ReadonlyMap<string, string>,
): Promise<RunState> {
  for (const event of decision.events) await runtime.append(event)
  // A final report may have arrived while the daemon was observing the panes.
  if (decision.commands.some(c => c.kind === 'abandon' && (c.why === 'deadline' || c.why === 'prompt-never-landed'))) {
    await runtime.readSentinels?.()
  }
  await reconcileRowLocks(runtime)
  let current = await runtime.replay()
  for (const command of decision.commands) {
    if (command.kind === 'wrap-up') {
      const row = current.running.find((item) => item.task.id === command.task)
      if (row === undefined || row.wrapUpAsked || runtime.now() >= command.cutoff || await paneIsBlocked(runtime, row)) continue
      await guardedSupervisionPrompt(runtime, row.task, String(command.task), 'wrap-up',
        { task: String(command.task), cutoff: new Date(command.cutoff).toISOString() },
        { origin: { kind: 'core', rule: ruleId('run-deadline') }, causedBy: null })
      current = await runtime.replay()
      continue
    }
    if (command.kind === 'continue') {
      await dispatchContinue(command, runtime)
      current = await runtime.replay()
      continue
    }
    if (command.kind === 'nudge') {
      await dispatchNudge(command, runtime)
      current = await runtime.replay()
      continue
    }
    if (command.kind === 'abandon') {
      await dispatchAbandon(command, runtime)
      current = await runtime.replay()
      continue
    }
    if (command.kind === 'wake') {
      await dispatchWake(command, runtime)
      current = await runtime.replay()
      continue
    }
    if (command.kind !== 'start-task') continue
    if (blocksStartsForFault(current.fault?.fault ?? null)) break
    current = await dispatchStartCommand(command, runtime, beforeStart, hosts)
    if (blocksStartsForFault(current.fault?.fault ?? null)) break
  }
  if (await reportRefusedRows(current, runtime)) return runtime.replay()
  return current
}

async function reportRefusedRows(state: RunState, runtime: DaemonTaskRuntime): Promise<boolean> {
  if (runtime.reportRefusedRow === undefined) return false
  let reported = false
  for (const refusal of state.rowPromptRetries ?? []) {
    if (!exhaustedRowPrompt(refusal) || refusal.reportedAt !== null) continue
    const row = state.running.find((item) => item.task.id === refusal.task)
    if (row === undefined) continue
    const observed = await runtime.observePane(row.pane, String(row.task.id)).catch(() => null)
    if (observed !== null) await recordPaneWait(row, observed, runtime)
    const detail = observed?.kind === 'open'
      ? observed.screen.trim().split(/\r?\n/).slice(-2).map((line) => line.trim()).filter(Boolean).join(' | ').slice(-140)
      : ''
    const screen = detail || 'no readable text'
    await runtime.reportRefusedRow(row.task.id, row.pane, refusal.prompt, screen)
    reported = true
  }
  return reported
}

async function dispatchContinue(
  command: Extract<Decided['commands'][number], { readonly kind: 'continue' }>,
  runtime: DaemonTaskRuntime,
): Promise<void> {
  const state = await runtime.replay()
  const active = state.running.find((item) => item.task.id === command.task && item.pane === command.pane)
  if (active === undefined || state.runId === null || await paneIsBlocked(runtime, active)) return
  const retry = state.rowPromptRetries?.find((item) => item.task === command.task && item.prompt === 'continue-after-limit')
  if (retry !== undefined) {
    if (!rowPromptDue(retry, state, instant(runtime.now())) || readsWorking(state, active.pane)) return
    if (await runtime.hostUnknown?.(String(command.task))) return
  }
  const slots = { task: String(command.task), runId: String(state.runId) }
  const rendered = render(promptFor('continue-after-limit'), slots)
  const grounding = groundedNotice(state)
  const body = grounding === null ? rendered.body : `${grounding}\n\n${rendered.body}`
  const outcome = await sendTaskPrompt(runtime, 'continue-after-limit', String(command.task), slots, body)
  if (outcome.kind === 'undelivered') {
    // The agent exited at the limit and left its shell: there is nothing to continue, so the row starts again.
    if (await agentIsGone(runtime, command.task)) {
      await returnToQueue({
        task: active.task, pane: active.pane, state, now: instant(runtime.now()), append: runtime.append,
        ...(runtime.cleanupTask === undefined ? {} : { cleanupTask: runtime.cleanupTask }),
      })
      await releaseRowLock(runtime, command.task)
    }
  }
}

/** True only when Herdr answers and lists no agent by the task's name. */
async function agentIsGone(runtime: DaemonTaskRuntime, task: Task['id']): Promise<boolean> {
  if (runtime.hasTaskPane === undefined) return false
  try { return !await runtime.hasTaskPane(String(task)) } catch { return false }
}

/**
 * Whether the run's latest window reading for the pane says `working`, as `decide` reads it. A
 * pane that paints a status line says so, and a working pane is never quiet.
 */
const readsWorking = (state: RunState, pane: PaneId): boolean =>
  state.readings.some((reading) => reading.kind === 'reading' && reading.source === pane && reading.paneState === 'working')

/**
 * Send the one nudge `quietOf` owes a quiet task, and record it so `quietOf` moves on to
 * `abandon` after one more `idleSpan`. `decide` asked at the top of the tick; the log may have
 * moved since, so `quietOf` is asked again and a task that painted or was already nudged is left
 * alone. A refused nudge has its own retry schedule and inspection window. Only
 * a delivered nudge starts the ordinary post-nudge clock.
 */
async function dispatchNudge(
  command: Extract<Decided['commands'][number], { readonly kind: 'nudge' }>,
  runtime: DaemonTaskRuntime,
): Promise<void> {
  const state = await runtime.replay()
  const active = state.running.find((item) => item.task.id === command.task)
  if (active === undefined || state.runId === null || runtime.paneFaults.has(active.pane) || await paneIsBlocked(runtime, active)) return
  if (quietOf(command.task, state, instant(runtime.now()), readsWorking(state, active.pane)).kind !== 'nudge') return
  if (await runtime.hostUnknown?.(String(command.task))) return
  const slots = { task: String(command.task), runId: String(state.runId) }
  const rendered = render(promptFor('quiet-task'), slots)
  const grounding = groundedNotice(state)
  const body = grounding === null ? rendered.body : `${grounding}\n\n${rendered.body}`
  await sendTaskPrompt(runtime, 'quiet-task', String(command.task), slots, body)
}

/** Put a prompt into a task's own pane, through the one helper that logs it. */
const sendTaskPrompt = (
  runtime: DaemonTaskRuntime, prompt: PromptKind, name: string, slots: PromptSlots, body: string, cause?: PromptCause,
): Promise<PromptOutcome> => sendPromptOnce({
  ...(cause === undefined ? {} : { cause }),
  append: runtime.append, clock: runtime.now, prompt, to: name, slots, why: errorText, send: () => runtime.sendPrompt(name, body),
})

/**
 * Abandon a running task: `task.abandoned`, `lock.released` for each lock it holds, and the pane
 * cleanup, the steps a pane-closed abandon takes too. A `quiet-after-nudge` abandon is checked
 * against the log first: a task that painted since the decision, or that a pane reading says is
 * working, is not quiet, and a row's budget (a long-run row's six hours) is never cut short by
 * a decision that has gone stale.
 */
async function dispatchAbandon(
  command: Extract<Decided['commands'][number], { readonly kind: 'abandon' }>,
  runtime: DaemonTaskRuntime,
): Promise<void> {
  const state = await runtime.replay()
  const active = state.running.find((item) => item.task.id === command.task)
  if (active === undefined || state.abandoned.some((item) => item.task === command.task)) return
  // A quiet-task decision must not release an expired round that is still being stopped.
  if (await endSpentRow(state, active, runtime) !== 'unspent') return
  const now = instant(runtime.now())
  if (command.why === 'deadline' && isGrounded(state)) return
  let lastSignal: Signal = { kind: 'went-working', at: active.since }
  if (command.why === 'deadline') lastSignal = lastSignalOf(state, command.task) ?? lastSignal
  if (command.why === 'no-signal-past-backstop' &&
      completionOf(command.task, state.sentinels, state, now).kind !== 'abandoned') return
  if (command.why === 'quiet-after-nudge' || command.why === 'prompt-never-landed') {
    if (await runtime.hostUnknown?.(String(command.task))) return
    if (runtime.paneFaults.has(active.pane) || await paneIsBlocked(runtime, active)) return
    const quiet = quietOf(command.task, state, now, readsWorking(state, active.pane))
    if (quiet.kind !== 'abandon' && quiet.kind !== 'prompt-never-landed') return
    if ((quiet.kind === 'abandon' ? 'quiet-after-nudge' : quiet.kind) !== command.why) return
    lastSignal = quiet.lastSignal
  }
  await abandonTask({
    task: command.task, pane: active.pane, state, why: command.why, lastSignal, now, append: runtime.append,
    ...(runtime.cleanupTask === undefined ? {} : { cleanupTask: runtime.cleanupTask }),
  })
  await releaseRowLock(runtime, command.task)
}

/**
 * Hand a `wake` to the runtime's wake hook, which owns the slots and the once-only guard for each
 * kind it answers. A hook that fails is recorded, not thrown: the tick goes on.
 */
async function dispatchWake(
  command: Extract<Decided['commands'][number], { readonly kind: 'wake' }>,
  runtime: DaemonTaskRuntime,
): Promise<void> {
  try { await runtime.wakePrompt?.(command.prompt) }
  catch (error) {
    await runtime.append({
      at: instant(runtime.now()), kind: 'daemon.fault_observed', operation: `wake ${command.prompt}`, message: errorText(error),
    })
  }
}

async function dispatchStartCommand(
  command: Extract<Decided['commands'][number], { readonly kind: 'start-task' }>,
  runtime: DaemonTaskRuntime,
  beforeStart?: BeforeStart,
  hosts?: ReadonlyMap<string, string>,
): Promise<RunState> {
  const taskState = await runtime.replay()
  const task = taskState.queue.find((candidate) => candidate.id === command.task)
  if (task === undefined) return taskState
  const hadStreakFault = (await runtime.startFailureState?.())?.streakFault ?? false
  const priorFailures = (await runtime.startFailureState?.())?.rows[String(task.id)]
  const history = priorFailures?.attempts ?? []
  if (history.length >= 3 && priorFailures?.outcome !== 'started' && priorFailures?.outcome !== 'abandoned') {
    const selected = chosenAgentAt(task, taskState, command.chainIndex ?? command.routing?.chainIndex ?? 0)
    const kind = selected.kind ?? taskAgentKind(taskState.taskKind)
    const pool = command.pool ?? poolFor(selected, kind)
    const recovery = await refusedStartRecoveryForTask(task, taskState, history, pool, runtime)
    if (recovery === 'held') return runtime.replay()
    if (recovery === 'settled') return runtime.replay()
    if (recovery === 'retry') {
      const attempt = history.length + 1
      return await startTaskAttempt(command, runtime, beforeStart, hosts?.get(String(task.id)), taskState, task, attempt, hadStreakFault)
    }
  }
  const attempt = await nextStartAttempt(runtime, String(task.id))
  if (attempt === null) return runtime.replay()
  return await startTaskAttempt(command, runtime, beforeStart, hosts?.get(String(task.id)), taskState, task, attempt, hadStreakFault)
}

async function startTaskAttempt(
  command: Extract<Decided['commands'][number], { readonly kind: 'start-task' }>,
  runtime: DaemonTaskRuntime,
  beforeStart: BeforeStart | undefined,
  admittedHost: string | undefined,
  taskState: RunState,
  task: Task,
  attempt: number,
  hadStreakFault: boolean,
): Promise<RunState> {
  const selected = chosenAgentAt(task, taskState, command.chainIndex ?? command.routing?.chainIndex ?? 0)
  const chosen: ChosenAgent = {
    ...selected,
    ...(command.routing === undefined ? {} : { model: command.routing.model, effort: command.routing.effort }),
    ...(command.model === undefined ? {} : { model: command.model }),
  }
  const kind = chosen.kind ?? taskAgentKind(taskState.taskKind)
  const adapter = runtime.adapters[kind]
  if (adapter === undefined) {
    await recordMissingTaskAdapter(runtime, kind)
    return runtime.replay()
  }
  const chainIndex = command.chainIndex ?? command.routing?.chainIndex
  const pool = command.pool ?? poolFor(chosen, kind)
  // A row whose lock another run holds stays queued: no pane starts, and the log says whose lock it is.
  if ((await takeRowLock(runtime, task)).kind === 'elsewhere') return runtime.replay()
  // From here every way out, a failed placement included, settles the lock.
  try {
    const server = modelServerLock(task, taskState, chainIndex ?? 0)
    if (server !== null && !(await takeServerLock(runtime, task.id, server))) {
      await holdForServer(runtime, task, server)
      return await runtime.replay()
    }
    // A row no host can take now waits, keeping no lock and opening no pane.
    const agent = { ...chosen, kind }
    let preparedPrompt: string | undefined
    let host = admittedHost
    if (runtime.placeTask !== undefined) {
      preparedPrompt = await renderStartPrompt(task, taskState, agent, runtime.taskPrompt)
      const placed = await runtime.placeTask(task, taskState, { agent, pool }, preparedPrompt)
      if (placed === false) return await runtime.replay()
      host = placed
    }
    if (await beforeStart?.(task, host) === false) return await runtime.replay()
    const startedAt = instant(runtime.now())
    const initialRead = await startAndObserveTask({
      task, state: taskState, chosen: agent, adapter, now: startedAt,
      ...(preparedPrompt === undefined ? {} : { preparedPrompt }),
      ...(host === undefined ? {} : { host }),
      ...(pool === undefined ? {} : { poolAgent: poolAgentFor(pool, taskState.pools) }),
      ...(kind !== 'agy' || runtime.agentRepo === undefined ? {} : { agentRepo: runtime.agentRepo }),
      ...(pool === undefined ? {} : { pool }),
      ...(chainIndex === undefined ? {} : { chainIndex }),
      ...(command.waitedSeconds === undefined ? {} : { waitedSeconds: command.waitedSeconds }),
      ...(taskState.runnerFaults === undefined ? {} : { runnerFaults: taskState.runnerFaults }),
      ...(runtime.readLimit === undefined ? {} : { readLimit: runtime.readLimit }),
      attempt, ...(runtime.cleanupTask === undefined ? {} : { cleanupTask: runtime.cleanupTask }),
      append: runtime.append, sendPrompt: runtime.sendPrompt, observePane: runtime.observePane,
      paneObserved: async (observation, pane) => observation.kind === 'open' && observation.blocked !== undefined
        && await recordPaneWait({ task, pane, since: startedAt }, observation, runtime),
      ...screenReader(runtime),
      ...(runtime.taskPrompt === undefined ? {} : { taskPrompt: runtime.taskPrompt }),
    })
    if (initialRead !== undefined) await rememberPaneFault(runtime, task.id, initialRead.pane, initialRead.observation)
  } finally {
    await settleRowLockAfterStart(runtime, task)
  }
  let current = await runtime.replay()
  const row = (await runtime.startFailureState?.())?.rows[String(task.id)]
  if (hadStreakFault && row?.outcome === 'started' && current.fault === null) {
    await runtime.append({
      at: instant(runtime.now()), kind: 'fault.cleared',
      why: 'A successful task start cleared the non-harness start-failure streak',
    })
    current = await runtime.replay()
  }
  const history = row?.attempts ?? []
  if (history.length < 3 || row?.outcome === 'started' || row?.outcome === 'abandoned') return current
  await refusedStartRecoveryForTask(task, current, history, pool, runtime)
  return runtime.replay()
}

async function refusedStartRecoveryForTask(
  task: Task,
  state: RunState,
  attempts: readonly { readonly at: number; readonly message?: string; readonly code?: string }[],
  pool: string | undefined,
  runtime: DaemonTaskRuntime,
): Promise<'held' | 'retry' | 'settled'> {
  // Older injected runtimes cannot inspect Herdr; preserve their existing three-attempt behavior.
  if (runtime.hasTaskPane === undefined) {
    await settleFailedStart(runtime, String(task.id), attempts)
    return 'settled'
  }
  let paneExists: boolean
  try { paneExists = await runtime.hasTaskPane(String(task.id)) }
  catch { paneExists = true }
  const startFailures = await runtime.startFailureState?.()
  const firstRefusalOrder = startFailures?.refusalOrders?.[String(task.id)] ?? Number.POSITIVE_INFINITY
  const samePoolSentinel = pool !== undefined && (startFailures?.successfulSentinels ?? []).some((sentinel) =>
    sentinel.task !== String(task.id) && sentinel.pool === pool && sentinel.order > firstRefusalOrder)
  const recovery = refusedStartRecovery({ attempts, now: runtime.now(), paneExists, samePoolSentinel })
  if (recovery.kind === 'retry') return 'retry'
  if (recovery.kind === 'hold') {
    // Logged as a `task.held`, so `decide` skips the row and its seat goes to the rows behind it until the hold lifts.
    if (!(state.heldRows ?? []).some((held) => held.task === task.id)) {
      await runtime.append({
        at: instant(runtime.now()), origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
        kind: 'task.held', task: task.id, cwd: String(task.cwd ?? ''), file: '',
        why: `${REFUSED_START_HOLD}: ${attempts.length} refused starts; held until ${new Date(recovery.until).toISOString()}`,
      })
    }
    return 'held'
  }
  if (recovery.kind === 'abandon') {
    const now = instant(runtime.now())
    await abandonTask({
      task: task.id, state, why: recovery.why, lastSignal: { kind: 'went-working', at: now }, now,
      append: runtime.append, ...(runtime.cleanupTask === undefined ? {} : { cleanupTask: runtime.cleanupTask }),
    })
    await releaseRowLock(runtime, task.id)
    return 'settled'
  }

  await settleFailedStart(runtime, String(task.id), attempts)
  return 'settled'
}

async function recordMissingTaskAdapter(runtime: DaemonTaskRuntime, kind: TaskAgentKind): Promise<void> {
  await runtime.append({
    at: instant(runtime.now()), kind: 'fault.raised',
    fault: { kind: 'harness-unreachable', detail: `Task-start circuit breaker: ${kind} adapter runtime is not configured` },
  })
}

function blocksStartsForFault(fault: Fault | null): boolean {
  return fault?.kind === 'harness-unreachable' && fault.detail.startsWith('Task-start circuit breaker:')
}

async function nextStartAttempt(runtime: DaemonTaskRuntime, task: string): Promise<number | null> {
  const row = (await runtime.startFailureState?.())?.rows[task]
  const history = row?.attempts ?? []
  if (row?.outcome === 'started' || row?.outcome === 'abandoned') return null
  if (history.length >= 3) return null
  const lastAttempt = history.at(-1)
  return lastAttempt !== undefined && runtime.now() - lastAttempt.at < 5_000 ? null : history.length + 1
}

const START_FAILURE_STREAK_LIMIT = 3

async function settleFailedStart(
  runtime: DaemonTaskRuntime,
  task: string,
  history: readonly { readonly at: number; readonly message?: string; readonly code?: string }[],
): Promise<void> {
  const state = await runtime.replay()
  if (state.fault !== null || state.abandoned.some((item) => String(item.task) === task)) return
  const lastFailure = [...history].reverse().find((attempt) => attempt.message !== undefined)
  const detail = lastFailure === undefined
    ? 'task start failed on all attempts'
    : [lastFailure.code, lastFailure.message].filter(Boolean).join(': ')
  const startFailureState = await runtime.startFailureState?.()
  const streak = startFailureState?.abandonedStreak ?? 0
  let cleanupFailure: string | undefined
  try { await runtime.cleanupTask?.(task) }
  catch (error) { cleanupFailure = errorText(error) }
  const message = [detail, cleanupFailure === undefined ? undefined : `cleanup: ${cleanupFailure}`].filter(Boolean).join('; ')
  if (isPersistentHarnessFailure(lastFailure)) {
    await runtime.append({
      at: instant(runtime.now()), kind: 'fault.raised',
      fault: { kind: 'harness-unreachable', detail: `Task-start circuit breaker: harness is persistently unreachable after three starts: ${message}` },
    })
    return
  }
  await runtime.append({
    at: instant(runtime.now()), kind: 'task.start_failed', task: taskId(task), attempts: history.length, message,
    ...(lastFailure?.code === undefined ? {} : { code: lastFailure.code }),
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  })
  if (!startFailureState?.streakFault && streak + 1 >= START_FAILURE_STREAK_LIMIT) {
    await runtime.append({
      at: instant(runtime.now()), kind: 'fault.escalated', prompt: 'recover-unknown-state',
      origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
    })
    await runtime.wakePrompt?.('recover-unknown-state')
    return
  }
}

function isPersistentHarnessFailure(
  failure: { readonly message?: string; readonly code?: string } | undefined,
): boolean {
  if (failure === undefined) return false
  if (failure.code === 'ECONNREFUSED' || failure.code === 'ENOTSOCK') return true
  return failure.code === 'ENOENT' && /socket|herdr/i.test(failure.message ?? '')
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined
  return code === undefined ? message : `${code}: ${message}`
}

export function chosenAgentAt(task: Task, state: RunState, index: number): ChosenAgent {
  const chain = pinnedChainFor(task, state.taskAgents, state.taskKind ?? 'claude', state.pools)
  return chain[index] ?? {}
}

function taskAgentKind(value: string | undefined): TaskAgentKind {
  return value === 'claude' || value === 'codex' || value === 'pi' || value === 'cursor' ||
    value === 'copilot' || value === 'opencode' ? value : 'claude'
}
