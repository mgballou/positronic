import type { RowPrompt } from '../../../packages/deciding/src/row-prompt-retry.js'
import { mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import {
  EMPTY_RUN_STATE,
  lanePools,
  TASK_AGENT_KINDS,
  absPath,
  agentName,
  agentFor,
  claudePoolPercent,
  codexPoolReading,
  decide,
  finishesBy,
  helperName,
  helperSlugFor,
  idlePoolAsks,
  paneId,
  pinnedChainFor,
  instant,
  isMeterPool,
  isCurrent,
  mins,
  secs,
  poolLimitedUntil,
  poolLimitPassedAt,
  readerKindForPool,
  laneId,
  pastCutoff,
  ruleId,
  readerPoolReading,
  reduce,
  runId,
  taskId,
} from '../../../packages/deciding/src/index.js'
import type { Event, EventDraft, EventId, PaneId, RunOutcome, ReaderShareTerms, RunState, Task, TaskAgentKind, PoolBudgetConfig } from '../../../packages/deciding/src/index.js'
import type { Instant } from '../../../packages/deciding/src/index.js'
import type { Decided } from '../../../packages/deciding/src/index.js'
import { paneWaits } from '../../../packages/deciding/src/blocked-pane.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { runnerRoleBounds, taskRoleBounds } from '../../../packages/deciding/src/roles.js'
import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { listRowQuestions } from '../../../packages/runtime/src/questions.js'
import { laneEnded, QUESTION_HOLD } from '../../../packages/deciding/src/decide.js'
import { withWakeNotes } from '../../../packages/runtime/src/notes.js'
import { promptFor, render, wakeWithNotes } from '../../../packages/deciding/src/prompt.js'
import type { PromptKind, PromptSlots } from '../../../packages/deciding/src/prompt.js'
import { HARNESS_ADAPTERS } from '../../../packages/deciding/src/adapters/registry.js'
import type { HarnessLauncher } from '../../../packages/deciding/src/adapters/harness.js'
import { chosenAgentAt, dispatchStartTasks, observeRunningTasks } from './dispatch.js'
import type { BeforeStart } from './dispatch.js'
import type { DaemonTaskRuntime } from './dispatch.js'
import { renderStartPrompt } from './supervise.js'
import type { PaneObservation } from './supervise.js'
import { herdrTaskRuntime } from './herdr-task.js'
import { hostedAgents } from '../../cli/src/hosts.js'
import { parsePaneId } from '../../../packages/hosts/src/context.js'
import type { HostSteps } from '../../cli/src/hosts.js'
import { sendRoutedPrompt } from './helper-start.js'
import { idleNotices } from './idle-notices.js'
import type { PromptCause } from './send-prompt.js'
import { sendPromptOnce, settleLeftoverPrompts } from './send-prompt.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import type { MachineLocks } from '../../../packages/locks/src/index.js'
import { lanePoolConcurrency, poolAdmissionConcurrency, SchedulerCapsSchema } from '../../../packages/records/src/index.js'
import { FileEventLog as FileEventLogAdapter } from '../../../packages/store/src/file-event-log.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { armedDir, clearAbandonedDrafts, createFile, mergeSettingFor, readText, replaceFile } from '../../../packages/runtime/src/index.js'
import { nightOfRun, takeArmedAtClaim } from './armed-take.js'
import type { GitCommandResult, GitCommandRunner, MergeCommandRunner } from '../../../packages/runtime/src/index.js'
import { harnessRoot, readConfig } from '../../cli/src/install-config.js'
import { laneNight, laneWindow } from '../../cli/src/lane-window.js'
import { poolWindowReader, readerCommand } from './pool-reader.js'
import type { PoolReadOptions } from './pool-reader.js'
import { codexBudgetOf, codexBudgetReader, recordCodexPools, resetExpiryNotice } from './codex-budget.js'
import type { CodexBudgetReading } from './codex-budget.js'
import { codexSessionsReader } from './codex-sessions.js'
import { claimDaemon, runClaimIsLive } from './claim.js'
import type { claimRun } from './claim.js'
import type { AlreadyClaim } from './claim.js'
import { MAX_READING_AGE_MS, admitStart, makeWay, observeDisk } from './admission.js'
import { writeScheduleStop } from '../../cli/src/control.js'
import { gateCodexTrust } from './codex-trust-reader.js'
import { folderExists, gateMissingFolder } from './missing-folder-gate.js'
import { codexEffortWhyFor, gateCodexEffort } from './codex-effort-gate.js'
import { askCodexModels, codexModelsReader } from './codex-models.js'
import type { CodexModelsReader } from './codex-models.js'
import { gatePaneAgents } from './pane-agent-gate.js'
import { isCodexTrustHold } from '../../../packages/deciding/src/codex-trust.js'
import { isCodexEffortHold } from '../../../packages/deciding/src/codex-effort.js'
import { isFolderTrustHold } from '../../../packages/deciding/src/folder-trust.js'
import { gateFolderTrust } from './folder-trust-gate.js'
import { isPaneAgentHold } from '../../../packages/deciding/src/pane-agent.js'
import { gateLargeOutputRows } from './disk-gate.js'
import { resolveRowModel } from './row-model.js'
import { HANDOFF_HOLD, gateHandoffRows } from './handoff-rows.js'
import { gateModelServerRows } from './row-locks.js'
import { readLaneEnd } from './lane-end.js'
import { cachedPullRequests, ghPullRequests, gatePathConflicts, pathsBlockStart, runGh } from './path-gate.js'
import type { PullRequestLister } from './path-gate.js'
import { freeDiskBytes } from '../../cli/src/machine-guards.js'
import type { FreeDiskReader } from '../../cli/src/machine-guards.js'
import type { ActiveCapacity, AdmissionReading, HostPlacement, PoolAdmission } from './admission.js'
import { readContinuation, seedFor } from './continuation.js'
import { askCodexAccount, codexAccountReader } from './codex-account.js'
import type { CodexAccountReader } from './codex-account.js'
import { archiveForeignControl } from './foreign-control.js'
import { SAFE_RUN_ID, applyInputs, archiveControlFiles, readSentinels, siblingFinished } from './inputs.js'
import type { QueueReads } from '../../cli/src/adopt-queues.js'
import { legacyDoneDir, loadQueueFiles } from './queue-loader.js'
import { stuckProposals } from './proposals.js'
import { finishedTaskCleanup } from './finished-task.js'
import { taskPromptText } from './task-prompt.js'
import { queueEmptyWake } from './desk-prompts.js'
import { mayPut, runPromptWake } from './run-prompts.js'
import { wakeFor } from '../../../packages/deciding/src/lane-wake.js'
import { sourceReaders } from './sources.js'
import type { InputResult } from './inputs.js'
import { standingChat } from './standing-chat.js'
import { deliverReportBack } from '../../../packages/runtime/src/report-back.js'
import type { HandoffReportBack } from '../../../packages/runtime/src/handoff.js'
import { publishRecap, settleWorkspaceAtRunEnd } from './publish-recap.js'
import { REFUSED_START_HOLD, foldStartFailures, liftRefusedStartHolds } from './start-failures.js'
import { fileMergeCycleStore, ghHostedReader, realBranchReader, runMergeCycle } from './merge-cycle.js'
import type { BranchReader, HostedReader, MergeCycleReport } from './merge-cycle.js'
import { eventFold } from './event-fold.js'
import { holdEventLog } from './held-log.js'
import type { HeldEventLog } from './held-log.js'
import { command as cliCommand } from '../../cli/src/command.js'
import { taskSpendFor } from './task-spend.js'
import { DEFAULT_CHAT_SPEND_SHARE, NightSpend, dropReader, meterChatShare, meterUsage, statusDropDir } from './usage-meter.js'
import { idlePoolWake } from './desk-prompts.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'
import type { PaneState } from './usage-meter.js'

type FileEventLog = EventLog & { readonly path: string; close(): Promise<void> }

/**
 * One cache per open writer. Recovery opens a new writer, so a failed write or a
 * repaired tail can never carry a projection across the reopen. Keep the store's
 * strict replay separate from events(), which tolerates malformed records.
 */
function cachedRunLog(log: FileEventLogAdapter) {
  type Projection = { seed: RunState; state: RunState }
  type Snapshot = {
    file: BigIntStats
    events?: readonly Event[]
    /** Our own lines after `events`. They join it at the next read, so a burst of appends copies a long log once. */
    unread?: readonly Event[]
    projection?: Projection
  }
  let cached: Snapshot | undefined
  async function snapshot(): Promise<Snapshot> {
    const file = await stat(log.path, { bigint: true })
    if (!cached || cached.file.dev !== file.dev || cached.file.ino !== file.ino || cached.file.size !== file.size ||
      cached.file.ctimeNs !== file.ctimeNs || cached.file.mtimeNs !== file.mtimeNs) cached = { file }
    return cached
  }

  return {
    path: log.path,
    get appended() { return log.appended },
    close: () => log.close(),
    sync: () => log.sync(),
    async events() {
      const view = await snapshot()
      if (!view.events) {
        const read = await log.events()
        // An append can fill this view while the read runs. The read already holds
        // that line, so keeping it beside `unread` would count the line twice.
        view.events ??= read
      }
      if (view.unread) {
        view.events = [...view.events, ...view.unread]
        delete view.unread
      }
      return view.events
    },
    async replay(seed: RunState) {
      const view = await snapshot()
      if (!view.projection || !isDeepStrictEqual(view.projection.seed, seed)) {
        view.projection = { seed, state: await log.replay(seed) }
      }
      return view.projection.state
    },
    async append(draft: EventDraft) {
      const before = cached && await snapshot().catch(() => undefined)
      // Capture completed reads only. A read still in flight may see the new line.
      const events = before?.events, unread = before?.unread ?? [], projection = before?.projection
      const event = await log.append(draft)
      // Only advance a known prefix by our own durable JSONL line. A concurrent
      // refresh or unexpected file change leaves the next read to the store.
      if (before && cached === before) {
        cached = undefined
        try {
          if (!events && (!projection || projection.state.droppedTail)) return event
          const after = await snapshot()
          const line = JSON.stringify(event)
          const { dev, ino, size } = before.file
          if (after.file.dev === dev && after.file.ino === ino &&
            after.file.size === size + BigInt(Buffer.byteLength(line) + 1)) {
            // A valid JSON object without a final newline can be read, but an
            // append joins it to the new record instead of adding a new line.
            if (!await log.hasRecordBoundary(size)) return event
            const written = JSON.parse(line) as Event
            if (events) {
              after.events = events
              after.unread = [...unread, written]
            }
            // A dropped final line may now be interior corruption. Let strict
            // replay decide, even when the flag came from an open-time repair.
            if (projection && !projection.state.droppedTail) {
              const { seed, state } = projection
              after.projection = { seed, state: reduce(state, written) }
            }
          }
        } catch {
          // A cache failure must never turn a successful write into a retry.
          cached = undefined
        }
      }
      return event
    },
  }
}

function holdFileEventLog(
  log: Awaited<ReturnType<typeof FileEventLogAdapter.open>>,
  root: Parameters<typeof FileEventLogAdapter.open>[0],
  run: Parameters<typeof FileEventLogAdapter.open>[1],
): HeldEventLog {
  return holdEventLog(cachedRunLog(log), { reopen: async () => cachedRunLog(await FileEventLogAdapter.open(root, run)) })
}

export type DaemonSession = {
  readonly run: ReturnType<typeof runId>
  readonly now: ReturnType<typeof instant>
  readonly log: HeldEventLog
  readonly laneClaim: Awaited<ReturnType<typeof claimRun>>['lane']
  readonly runClaim: Awaited<ReturnType<typeof claimRun>>['run']
  readonly state: Awaited<ReturnType<FileEventLog['replay']>>
  readInputs(): Promise<InputResult>
  nextDecision(): Promise<Decided>
  admit(decision: Decided, poolCaps?: Readonly<Record<string, number>>): Promise<Decided>
  observeTasks(): Promise<void>
  reportBlocked(): Promise<void>
  dispatch(decision: Decided): Promise<'dispatched' | 'deferred'>
  /** merge the finished rows GitHub shows ready. Without a `merge` block it makes no call. */
  mergeCycle(): Promise<MergeCycleReport | { readonly skipped: 'not-due' | 'failed' }>
  /** Cancel any merge a cycle in progress has not yet run; used before shutdown waits for it. */
  haltMerging(): void
  /** Push a git-backed instance workspace once at run end and record `workspace.settled`. */
  settleWorkspace(): Promise<void>
  close(): Promise<void>
  /** Agent-host placement; absent with no hosts configured. */
  readonly hosts?: HostSteps
}

type PollableReportBack = Pick<HandoffReportBack, 'resolver'> & {
  /** `id` names the report across restarts. */
  readonly deliver: (pane: string, body: string, id: string) => void | Promise<void>
  readonly flush?: () => Promise<void>
  /** Held for a busy chat, and sent, under an id a report was delivered with. */
  readonly isWaiting?: (id: string) => Promise<boolean>
  readonly isSent?: (id: string) => Promise<boolean>
}

export type BootDependencies = {
  readonly scheduled?: { readonly title: string; readonly deadline: Instant; readonly concurrency: number; readonly claimLane: string; readonly poolCaps: Readonly<Record<string, number>> }
  /** Resume a previously selected window run without displacing another lane. */
  readonly resumeRun?: string
  /** A scheduled start may need to clear a stale run before opening its window. */
  readonly makeWayForWindow?: boolean
  /** Asked last before each row's pane opens; `false` leaves the row queued. */
  readonly mayStart?: () => Promise<boolean>
  readonly locks?: MachineLocks
  /**
   * F34 allows one live run per instance. Sessions one controller owns share
   * its instance instead: the weekly controller sets `shared` so it can drain
   * earlier windows beside the current one.
   */
  readonly instanceClaim?: 'shared'
  /** What the release check before this run found, recorded on a new run's `run.started`. */
  readonly releaseNote?: string
  readonly now?: () => number
  /** How a lane's boot waits between asks while an earlier lane's run lets go. Tests inject one. */
  readonly sleep?: (ms: number) => Promise<void>
  readonly readPoolBudget?: (
    pool: string,
    at: Instant,
    budget: import('../../../packages/deciding/src/index.js').PoolBudgetConfig,
    terms: ReaderShareTerms,
    kind?: TaskAgentKind,
    read?: PoolReadOptions,
  ) => Promise<AdmissionReading>
  /** Free bytes under a path. Tests inject one; the daemon otherwise asks the filesystem. */
  readonly measureDisk?: FreeDiskReader
  /** Supplies configured host readings for a task; omit to keep starts local. */
  readonly hostPlacementForTask?: (task: Task, state: RunState) => HostPlacement | undefined
  /** Receives the admitted host at the dispatch boundary; remote transport is supplied separately. */
  readonly onHostSelected?: (task: Task, host: string) => Promise<void>
  /** Codex's answer to `account/rateLimits/read`. Tests inject one; the daemon otherwise asks `codex app-server`. */
  readonly askCodexAccount?: () => Promise<unknown>
  /** Codex's answer to `model/list`, one page at a time. Tests inject one; the daemon otherwise asks `codex app-server`. */
  readonly askCodexModels?: (cursor: string | null) => Promise<unknown>
  /** The open pull requests of the repository at a directory. Tests inject one; the daemon otherwise asks `gh`. */
  readonly pullRequests?: PullRequestLister
  readonly taskAdapters?: Partial<Record<TaskAgentKind, IntegrationAdapter>>
  readonly launchHarness?: HarnessLauncher
  readonly probeHarness?: () => Promise<void>
  readonly sendPrompt?: (name: string, prompt: string) => Promise<void>
  readonly observePane?: (pane: PaneId, task?: string) => Promise<PaneObservation>
  /** Presses keys in a task's pane. Absent while `sendPrompt` is injected, so a test never reaches a real Herdr. */
  readonly sendKeys?: (name: string, keys: readonly string[]) => Promise<void>
  readonly hasTaskPane?: (task: string) => Promise<boolean>
  readonly reportBack?: PollableReportBack
  /** GitHub as the merge cycle reads it. Tests inject one; the daemon otherwise asks `gh`. */
  readonly hostedReader?: HostedReader
  /** The branch a finished row's directory has checked out. */
  readonly branchOf?: BranchReader
  /** Runs the merge command the cycle chose. The daemon otherwise runs it with `gh`. */
  readonly runMerge?: MergeCommandRunner
  /** Runs git for run-end workspace settle. Tests may inject one; the daemon otherwise runs `git`. */
  readonly gitRunner?: GitCommandRunner
  /** Runs herdr for task panes, routed prompts and helpers. Tests inject a fake; the daemon otherwise runs the command. */
  readonly herdrRun?: HerdrRun
}

const herdrCommand: HerdrRun = (program, args) => cliCommand(program, args)

const argument = (args: readonly string[], name: string): string => {
  const index = args.indexOf(name)
  const value = index < 0 ? undefined : args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing ${name}`)
  return value
}

/** A flag that may be left out; given without its value, it is refused. */
const optionalArgument = (args: readonly string[], name: string): string | undefined =>
  args.includes(name) ? argument(args, name) : undefined

/** `--until HH:MM` is the run's own deadline: the next local time it names. */
function untilDeadline(value: string, now: Instant): Instant {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (match === null) throw new Error(`Invalid --until ${value}; expected HH:MM`)
  const hour = Number(match[1])
  const minute = Number(match[2])
  const today = new Date(Number(now))
  today.setHours(hour, minute, 0, 0)
  if (today.getTime() >= Number(now)) return instant(today.getTime())

  const tomorrow = new Date(Number(now))
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(hour, minute, 0, 0)
  return instant(tomorrow.getTime())
}

const defaultSchedulerCaps = SchedulerCapsSchema.parse({})
const defaultPoolCaps = defaultSchedulerCaps.pools
const START_RESERVATION_TTL_MS = 120_000
/** The merge cycle reads GitHub once a minute unless `POSITRONIC_MERGE_POLL_MS` says otherwise. */
const MERGE_CYCLE_DEFAULT_MS = 60_000
const MERGE_CYCLE_MIN_MS = 1_000
/** The daemon ticks once a second; GitHub hears from it once a minute. */
const PULL_REQUEST_CACHE_MS = 60_000

type StartReservation = {
  readonly version: 1
  readonly run: string
  readonly task: string
  readonly poolChain: readonly string[]
  readonly family: string | null
  readonly pid: number
  readonly expiresAt: number
}

type StartReservationFile = { readonly task: string; readonly path: string }

function safeRunId(value: string): ReturnType<typeof runId> {
  if (!SAFE_RUN_ID.test(value)) {
    throw new Error('Invalid --run; it must be a safe path segment of letters, digits, underscores or dashes')
  }
  return runId(value)
}

export function stateRoot(env: Readonly<Record<string, string | undefined>>): string {
  const home = env['HOME'] ?? homedir()
  const xdg = env['XDG_STATE_HOME']
  return join(xdg !== undefined && isAbsolute(xdg) ? xdg : join(home, '.local', 'state'), 'positronic')
}

export function taskAdaptersFor(
  config: Awaited<ReturnType<typeof readConfig>>,
  launch: HarnessLauncher,
): Partial<Record<TaskAgentKind, IntegrationAdapter>> {
  return {
    claude: HARNESS_ADAPTERS['claude-code']({ launch }),
    codex: HARNESS_ADAPTERS.codex({ launch }),
    cursor: HARNESS_ADAPTERS.cursor({ launch }),
    copilot: HARNESS_ADAPTERS.copilot({ launch }),
    opencode: HARNESS_ADAPTERS.opencode({ launch }),
    pi: HARNESS_ADAPTERS.pi({ launch }),
    agy: HARNESS_ADAPTERS.agy({ launch }),
  }
}

function scheduledConfig(config: Awaited<ReturnType<typeof readConfig>>, scheduled: BootDependencies['scheduled']) {
  if (scheduled !== undefined && config.pools !== undefined) {
    config.pools = lanePools(config.pools, { pools: scheduled.poolCaps })
  }
  return config
}

// The control file has a single log owner. Every regular run reads the committed
// limits independently, even when another lane consumed the control file.
async function regularPoolCaps(folder: string, laneName: string): Promise<Record<string, number>> {
  const config = await readConfig(folder)
  const lane = config.lanes.find(candidate => candidate.name === laneName)
  if (lane === undefined) throw new Error(`Missing lane ${laneName} in positronic.config.json`)
  return effectiveCaps(config, lane)
}

const holdsMeter = (state: RunState, name: string): boolean => {
  const pool = state.pools?.[name]
  return pool !== undefined && isMeterPool(pool)
}

// Let the core see the same limits as final admission, including built-in
// pools first capped after boot. Preserve routing and budgets from the seed.
// A dollar meter keeps its zero slots: a schedule's caps arrive here unfiltered.
function withAdmissionCaps(state: RunState, caps: Readonly<Record<string, number>> | undefined): RunState {
  if (caps === undefined || Object.keys(caps).length === 0) return state
  const limits = Object.fromEntries(Object.entries(caps).flatMap(([name, concurrency]) =>
    holdsMeter(state, name) ? [] : [[name, { ...state.pools?.[name], concurrency }]]))
  return { ...state, pools: { ...state.pools, ...limits } }
}

function effectiveCaps(config: Awaited<ReturnType<typeof readConfig>>, lane: typeof config.lanes[number]) {
  const caps = Object.fromEntries(Object.entries(config.pools ?? {}).map(([name, pool]) => [name, pool.concurrency]))
  for (const [name, cap] of Object.entries(lane.poolCaps ?? {})) {
    caps[name] = lanePoolConcurrency(config.pools?.[name]?.concurrency, cap)
  }
  return caps
}

/**
 * The seats of a run of a lane with no weekly schedule: the lane's `concurrency` and, for each
 * pool in its `poolCaps`, the lower of that cap and the pool's own `concurrency`. Explicit pool
 * concurrency replaces scheduler defaults, even when it is higher; defaults fill only missing
 * values. A schedule's caps replace these for a scheduled run.
 */
function laneSeats(config: Awaited<ReturnType<typeof readConfig>>, lane: Awaited<ReturnType<typeof readConfig>>['lanes'][number], scheduled: BootDependencies['scheduled']) {
  if (scheduled !== undefined) return { totalLimit: scheduled.concurrency, concurrency: scheduled.concurrency }
  if (lane.poolCaps !== undefined && config.pools !== undefined) {
    const poolCaps = effectiveCaps(config, lane)
    config.pools = Object.fromEntries(Object.entries(config.pools).map(([pool, value]) =>
      [pool, { ...value, concurrency: poolCaps[pool] ?? value.concurrency }]))
  }
  return { totalLimit: lane.concurrency ?? defaultSchedulerCaps.total, concurrency: lane.concurrency }
}

function deadlineForLane(
  lane: Awaited<ReturnType<typeof readConfig>>['lanes'][number],
  lanes: Awaited<ReturnType<typeof readConfig>>['lanes'],
  scheduled: BootDependencies['scheduled'],
  now: Instant,
): Instant | null {
  if (scheduled !== undefined) return scheduled.deadline
  if (lane.until === undefined) return null
  const window = laneWindow(lane, lanes, new Date(Number(now)))
  if (Number(now) < window.end.getTime()) return instant(window.end.getTime())
  // Between windows the run is the next window's (`runForLane`), so an early start ends with that window.
  const next = new Date(window.start)
  next.setDate(next.getDate() + 1)
  return instant(laneWindow(lane, lanes, next).end.getTime())
}

/** `--until` gives the run its own deadline in place of its lane's. */
function runDeadline(
  args: readonly string[],
  lane: Awaited<ReturnType<typeof readConfig>>['lanes'][number],
  lanes: Awaited<ReturnType<typeof readConfig>>['lanes'],
  scheduled: BootDependencies['scheduled'],
  now: Instant,
): Instant | null {
  const until = optionalArgument(args, '--until')
  return until === undefined ? deadlineForLane(lane, lanes, scheduled, now) : untilDeadline(until, now)
}

export function runForLane(
  lane: Awaited<ReturnType<typeof readConfig>>['lanes'][number],
  lanes: Awaited<ReturnType<typeof readConfig>>['lanes'],
  now: Instant,
): string {
  return `${laneNight(lane, lanes, new Date(Number(now)))}-${lane.name}`
}

export type AlreadyBoot = (AlreadyClaim & { readonly reason: 'live' }) | {
  readonly kind: 'already'
  readonly reason: 'ended'
  readonly run: string
  readonly pid: null
}

export type BootResult = DaemonSession | AlreadyBoot
type HasRunFlag<Args extends readonly string[]> = Args extends readonly [infer Head extends string, ...infer Tail extends readonly string[]]
  ? Head extends '--run' ? true : HasRunFlag<Tail>
  : false
type BootReturn<Args extends readonly string[]> = number extends Args['length']
  ? DaemonSession
  : HasRunFlag<Args> extends true ? DaemonSession : BootResult

async function stateAfterContinuation(
  log: FileEventLog,
  continuation: Awaited<ReturnType<typeof readContinuation>>,
  run: ReturnType<typeof runId>,
  laneName: string,
  title: string,
  now: Instant,
  deadline: Instant | null,
  seed: ReturnType<typeof seedFor>,
  armed: { readonly dir: string; readonly night: string | null },
  releaseNote?: string,
): Promise<Awaited<ReturnType<FileEventLog['replay']>>> {
  let state = continuation.kind === 'new'
    ? await log.replay(EMPTY_RUN_STATE(seed))
    : continuation.state
  const takeArmed = (causedBy: EventId | null) =>
    takeArmedAtClaim({ log, dir: armed.dir, lane: laneName, run, night: armed.night, at: now, causedBy })
  if (continuation.kind === 'new') {
    const claimed = await log.append({
      kind: 'run.claimed',
      runId: run,
      lane: laneId(laneName),
      title,
      origin: { kind: 'schedule' },
      causedBy: null,
      at: now,
    })
    // An override armed ahead is on before the run starts, so its first tick already runs past the cap.
    await takeArmed(claimed.id)
    const started = await log.append({
      kind: 'run.started',
      at: now,
      origin: { kind: 'schedule' },
      causedBy: claimed.id,
      deadline,
      ...(releaseNote === undefined ? {} : { releaseNote }),
    })
    await log.append({
      kind: 'phase.entered',
      at: now,
      origin: { kind: 'schedule' },
      causedBy: started.id,
      phase: 'armed',
      from: 'idle',
    })
    state = await log.replay(EMPTY_RUN_STATE(seed))
  } else {
    // A run resumed on its claim takes what was armed for it while no daemon held the lane.
    const settled = await takeArmed(state.recent.at(-1)?.id ?? null)
    // A prompt the last daemon was putting when it died counts as one that landed.
    const assumed = await settleLeftoverPrompts(log, now)
    if (settled.taken + settled.expired + assumed > 0) state = await log.replay(EMPTY_RUN_STATE(seed))
  }
  return state
}

/**
 * Take this boot's claims. A lane's own boot that finds another lane's own run
 * holding the instance stops that run and waits for it to let go.
 */
function claimOrMakeWay(
  locks: MachineLocks,
  boot: { readonly instance: string; readonly laneName: string; readonly run: string; readonly named: boolean; readonly deadline: Instant | null; readonly state: string; readonly folder: string },
  dependencies: BootDependencies,
  env: Readonly<Record<string, string | undefined>>,
): ReturnType<typeof claimDaemon> {
  const clock = dependencies.now ?? Date.now
  const records = { folder: join(boot.state, boot.instance), now: clock }
  const shared = dependencies.instanceClaim === 'shared'
  return makeWay({
    claim: (refusal) => claimDaemon(locks, {
      instance: boot.instance,
      lane: dependencies.scheduled?.claimLane ?? boot.laneName,
      run: boot.run,
      shared,
      validateInstance: async () => {
        if ((await readConfig(boot.folder)).name !== boot.instance) throw new Error('Instance renamed; retry the run')
      },
      allowAlready: !boot.named,
      named: boot.named,
      refusal,
    }, records),
    lane: boot.laneName,
    run: boot.run,
    named: boot.named || shared || (dependencies.resumeRun !== undefined && !dependencies.makeWayForWindow),
    deadline: boot.deadline,
    sendStop: (run, now) => writeScheduleStop(boot.instance, run, env, now),
    locks,
    records,
    now: clock,
    sleep: dependencies.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
  })
}

async function sweepBootDrafts(directories: readonly string[]): Promise<void> {
  for (const directory of directories) {
    await clearAbandonedDrafts(directory).catch((error: unknown) => {
      process.stderr.write(`positronic: could not clear abandoned record drafts: ${String(error)}\n`)
    })
  }
}

/** Load the sole instance config, claim its lane and replay or create the named run. */
export function boot<const Args extends readonly string[]>(
  args: Args,
  env?: Readonly<Record<string, string | undefined>>,
  dependencies?: BootDependencies,
): Promise<BootReturn<Args>>
export async function boot(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  dependencies: BootDependencies = {},
): Promise<BootResult> {
  const folder = argument(args, '--config'), laneName = argument(args, '--lane'), namedRun = optionalArgument(args, '--run')
  const config = scheduledConfig(await readConfig(folder), dependencies.scheduled)
  // The weekly controller may reopen a run that is still draining after its lane went off. It holds new starts itself.
  const lane = config.lanes.find((candidate) => candidate.name === laneName && (candidate.on || dependencies.scheduled !== undefined))
  if (lane === undefined) throw new Error(`Lane ${laneName} is missing or off in positronic.config.json`)
  const now = instant((dependencies.now ?? Date.now)()), deadline = runDeadline(args, lane, config.lanes, dependencies.scheduled, now)
  const run = safeRunId(namedRun ?? dependencies.resumeRun ?? runForLane(lane, config.lanes, now))
  const seats = laneSeats(config, lane, dependencies.scheduled)
  const seed = seedFor(config, {
    ...(seats.concurrency === undefined ? {} : { concurrency: seats.concurrency }), ...(dependencies.scheduled ?? {}), deadline,
    ...(lane.refill === undefined ? {} : { refill: lane.refill }), ...(lane.endsWith === undefined ? {} : { endsWith: lane.endsWith }),
  })
  const state = stateRoot(env)
  const launchDir = join(state, config.name, 'runs', run, 'herdr-launches')
  const { agents, localHerdr, herdr, taskAdapters, probeHarness, sendPrompt, observePane, paneLook, hasTaskPane, sendKeys } = paneRuntime(config, env, dependencies, launchDir)
  await mkdir(state, { recursive: true })
  const locks = dependencies.locks ?? machineLocks({
    instance: config.name,
    root: defaultLocksRoot(env, env['HOME'] ?? homedir()),
  })
  const clock = dependencies.now ?? Date.now
  const claims = await claimOrMakeWay(locks, { instance: config.name, laneName, run, named: namedRun !== undefined, deadline, state, folder }, dependencies, env)
  if ('kind' in claims) return { ...claims, reason: 'live' }
  // A boot that waited for an earlier lane's run begins when it took the claim, not when it fired.
  const begun = instant(clock())
  let log: HeldEventLog | undefined
  try {
    const logRoot = absPath(join(state, config.name))
    await sweepBootDrafts([logRoot, join(state, 'machine')])
    const openedLog = await FileEventLogAdapter.open(logRoot, run), continuation = await readContinuation(openedLog, config, run, seed)
    log = holdFileEventLog(openedLog, logRoot, run)
    if (dependencies.resumeRun !== undefined && continuation.kind === 'new') throw new Error(`Run ${run} has no claim to resume`)
    if (continuation.kind === 'ended' && dependencies.scheduled === undefined) {
      if (namedRun !== undefined) throw new Error(`Run ${run} has already ended`)
      await log.close()
      log = undefined
      await claims.release()
      return { kind: 'already', reason: 'ended', run, pid: null }
    }
    if (continuation.kind === 'open' && continuation.state.lane !== laneId(laneName)) {
      throw new Error(`Run ${run} belongs to lane ${continuation.state.lane ?? 'unknown'}, not ${laneName}`)
    }
    const { codexAccount, lastAccount } = codexAccountFor(dependencies, env, clock)
    const stateProjection = await stateAfterContinuation(log, continuation, run, laneName, dependencies.scheduled?.title ?? laneName, begun, deadline, seed, {
      dir: armedDir(logRoot),
      night: nightOfRun(run, laneName, namedRun !== undefined || dependencies.scheduled !== undefined),
    }, dependencies.releaseNote)
    const configured = configuredPoolReader(config, clock, env, codexAccount, () => lastAccount() ?? stateProjection.codexAccount)
    const readPoolBudget = dependencies.readPoolBudget ?? configured.read
    const reportBack = dependencies.reportBack ?? standingChat({
      config, run: dependencies.herdrRun ?? herdrCommand, home: env['HOME'] ?? homedir(), locks, root: logRoot, clock,
      append: log.append.bind(log),
    })
    return await makeSession({
      run, now: begun, stateRootPath: state, name: config.name, laneName, config, home: env['HOME'] ?? homedir(), seed, log: log!, stateProjection, claims,
      locks, totalLimit: seats.totalLimit, ...(dependencies.scheduled === undefined ? {} : { scheduledCaps: dependencies.scheduled.poolCaps }),
      clock: dependencies.now ?? Date.now, readPoolBudget, closePoolReads: configured.close, codexAccount,
      readCodexModels: codexModelsReader({ now: clock, ask: dependencies.askCodexModels ?? ((cursor) => askCodexModels(env, cursor)) }),
      measureDisk: dependencies.measureDisk ?? freeDiskBytes, pullRequests: pullRequestsFor(dependencies), taskAdapters, sendPrompt, observePane, paneLook, reportBack,
      // A configured fleet places under the row lock, after dispatch selects the runner.
      ...hostPlacementOptions(agents.steps, dependencies.hostPlacementForTask),
      ...(dependencies.onHostSelected === undefined ? {} : { onHostSelected: dependencies.onHostSelected }),
      ...(sendKeys === undefined ? {} : { sendKeys }), routeHelpers: dependencies.sendPrompt === undefined,
      closeWorkspace: herdr.closeWorkspace, mayStart: dependencies.mayStart, hasTaskPane, probeHarness, mergeCycle: mergeCycleFor(dependencies, env), gitRunner: dependencies.gitRunner ?? gitRunnerFor(env),
      statusDrop: statusDropDir(env, env['HOME'] ?? homedir()), herdrRun: dependencies.herdrRun ?? herdrCommand, paneOf: localHerdr.paneOf,
    })
  } catch (error) {
    try {
      await log?.close()
    } finally {
      await claims.release()
    }
    throw error
  }
}

type PaneLook = (pane: PaneId) => Promise<{ readonly kind: PaneObservation['kind'] }>

/**
 * Which panes are still there, for one count of the seats. Herdr names every local pane in one call,
 * so the count asks it once, not twice for each running row. A pane on an agent host is asked after there.
 */
function lookOnce(openPanes: () => ReadonlySet<unknown>, observeHosted: PaneLook): PaneLook {
  let open: ReadonlySet<unknown> | undefined
  return async (pane) => parsePaneId(pane) === null
    ? { kind: (open ??= openPanes()).has(String(pane)) ? 'open' : 'closed' }
    : observeHosted(pane)
}

/** How this boot reaches its panes: herdr and any agent hosts, or what a test put in their place. */
function paneRuntime(
  config: Awaited<ReturnType<typeof readConfig>>, env: Readonly<Record<string, string | undefined>>, dependencies: BootDependencies,
  launchDir: string,
) {
  const localHerdr = herdrTaskRuntime(config, dependencies.herdrRun, undefined, launchDir)
  const agents = hostedAgents({
    config, local: localHerdr, stateDirectory: join(stateRoot(env), config.name), env, now: dependencies.now ?? Date.now,
    prompt: (task, state, agent) => renderStartPrompt(task, state, agent, taskPromptFor(config, config.name)),
  })
  const herdr = agents.runtime
  const launchHarness = dependencies.launchHarness ?? herdr.launch
  const taskAdapters = dependencies.taskAdapters ?? taskAdaptersFor(config, launchHarness)
  const probeHarness = dependencies.probeHarness ?? herdr.probe
  const sendPrompt = dependencies.sendPrompt ?? herdr.sendPrompt, observePane = dependencies.observePane ?? herdr.observePane
  const paneLook = dependencies.observePane === undefined ? () => lookOnce(localHerdr.openPanes, herdr.observePane) : () => observePane
  const hasTaskPane = dependencies.hasTaskPane ?? (async (task: string) => herdr.hasAgent(task))
  const sendKeys = dependencies.sendKeys ?? (dependencies.sendPrompt === undefined ? herdr.sendKeys : undefined)
  return { agents, localHerdr, herdr, taskAdapters, probeHarness, sendPrompt, observePane, paneLook, hasTaskPane, sendKeys }
}

/** The account reader every caller of a session shares, and the last answer any of them got. */
function codexAccountFor(
  dependencies: BootDependencies,
  env: Readonly<Record<string, string | undefined>>,
  now: () => number,
): { readonly codexAccount: CodexAccountReader; readonly lastAccount: () => RunState['codexAccount'] } {
  const read = codexAccountReader({ now, ask: dependencies.askCodexAccount ?? (() => askCodexAccount(env)) })
  let last: RunState['codexAccount']
  return {
    codexAccount: async (maxAgeMs) => {
      const reading = await read(maxAgeMs)
      if (reading !== null) last = reading.account
      return reading
    },
    lastAccount: () => last,
  }
}

function mergeCycleFor(
  dependencies: BootDependencies,
  env: Readonly<Record<string, string | undefined>>,
): MakeSessionInput['mergeCycle'] {
  return {
    hosted: dependencies.hostedReader ?? ghHostedReader(),
    branchOf: dependencies.branchOf ?? realBranchReader,
    run: dependencies.runMerge ?? ((command, args) => runMergeCommand(command, args)),
    intervalMs: mergeIntervalMs(env),
  }
}

async function recordBaselineBeforeStart(
  task: Task,
  config: Awaited<ReturnType<typeof readConfig>>,
  hosted: HostedReader,
  store: ReturnType<typeof fileMergeCycleStore>,
): Promise<void> {
  if (config.merge === undefined || store.baselines === undefined || store.recordBaseline === undefined) return
  const cwd = String(task.cwd ?? config.folder)
  const { repo } = await hosted.repoFor(cwd)
  if (mergeSettingFor(config.merge, repo) === undefined || (await store.baselines())[String(task.id)] !== undefined) return
  const baseline = await hosted.baselineCheck?.(cwd)
  if (baseline !== undefined) await store.recordBaseline(String(task.id), baseline.result, baseline.sha)
}

function mergeIntervalMs(env: Readonly<Record<string, string | undefined>>): number {
  const configured = Number(env['POSITRONIC_MERGE_POLL_MS'])
  return Number.isFinite(configured) && configured >= MERGE_CYCLE_MIN_MS ? configured : MERGE_CYCLE_DEFAULT_MS
}

/** Hosted merge and stack operations use the same gh runner. */
async function runMergeCommand(command: string, args: readonly string[]): Promise<void> {
  if (command !== 'gh') throw new Error(`The merge cycle runs only gh, not ${command}`)
  await runGh(args, process.cwd())
}

/** An injected lister is used as given; the real `gh` one asks at most once per cache window. */
function pullRequestsFor(dependencies: BootDependencies): PullRequestLister {
  return dependencies.pullRequests ?? cachedPullRequests(ghPullRequests(), PULL_REQUEST_CACHE_MS, dependencies.now ?? Date.now)
}

/** Poll the account with no panes running as well as during a burn. */
const CODEX_REFRESH_AFTER = Number(mins(1))
/** A limit whose line names no reset is worth a newer answer than the meter keeps. */
const LIMIT_READING_MAX_AGE = Number(mins(1))
/** The limit meter is asked rarely and decides what happens to a pane, so it waits longer than admission. */
const LIMIT_READ_WAIT = Number(secs(10))

/**
 * What a pool's meter says about a limit whose pane names no reset. Codex states
 * the reset; any other pool's reader gives only the share spent. The day share is
 * left out: a pool ahead of its pace is not one whose account is shut.
 */
function limitReaderFor(input: {
  readonly codexAccount: CodexAccountReader
  readonly readPoolBudget: BootDependencies['readPoolBudget']
  readonly replay: () => Promise<RunState>
  readonly clock: () => number
}): NonNullable<DaemonTaskRuntime['readLimit']> {
  return async (pool, kind) => {
    if (kind === 'codex') {
      const account = await input.codexAccount(LIMIT_READING_MAX_AGE)
      if (account !== null) return account.limit
    }
    const state = await input.replay()
    const budget = state.pools?.[pool]?.budget
    if (budget?.shape !== 'window' || input.readPoolBudget === undefined) return null
    const at = instant(input.clock())
    const reading = await input.readPoolBudget(pool, at, { ...budget, pace: 'none' }, shareTermsOf(state, at),
      TASK_AGENT_KINDS.find((candidate) => candidate === kind), readAfresh(pool, state, at, LIMIT_READ_WAIT))
    return reading.kind === 'reading' && at - reading.readAt <= MAX_READING_AGE_MS
      ? { spent: reading.percent >= 100, resetsAt: null }
      : null
  }
}

type WindowBudget = Extract<PoolBudgetConfig, { readonly shape: 'window' }>

/** A figure read before the pool's last limit lifted is read again. */
function readAfresh(pool: string, state: RunState, at: Instant, waitMs?: number): PoolReadOptions {
  const since = poolLimitPassedAt(pool, state, at)
  return { ...(since === null ? {} : { since }), ...(waitMs === undefined ? {} : { waitMs }) }
}

function configuredPoolReader(
  config: Awaited<ReturnType<typeof readConfig>>,
  clock: () => number,
  env: Readonly<Record<string, string | undefined>>,
  codexAccount: CodexAccountReader,
  /** The last account answer, whichever caller asked for it. */
  lastAccount: () => RunState['codexAccount'],
): { readonly read: NonNullable<BootDependencies['readPoolBudget']>; readonly close: () => void } {
  const windows = poolWindowReader(readerCommand(config.folder), () => instant(clock()), { scope: config.folder })
  const codexSessions = codexSessionsReader(join(env['CODEX_HOME'] ?? join(homedir(), '.codex'), 'sessions'))
  const readSessions = codexBudgetReader(codexSessions, () => instant(clock()), lastAccount)
  const readCodex = (reading: CodexBudgetReading | null, at: Instant, budget: WindowBudget, terms: ReaderShareTerms): AdmissionReading => {
    if (reading === null || reading.readAt == null) return { kind: 'unavailable' }
    const evaluated = codexPoolReading(reading, at, { ...terms, pace: budget.pace }, budget.ceilingPct)
    if (evaluated.percent === null) return { kind: 'unavailable' }
    return {
      kind: 'reading',
      percent: Number(evaluated.percent),
      readAt: reading.readAt,
      paceGap: evaluated.paceGap,
      ...(reading.weekResetsAt === undefined ? {} : { resetsAt: reading.weekResetsAt }),
      ...(evaluated.held === undefined ? {} : { heldBy: evaluated.held }),
    }
  }

  /** The figures of the account Codex is signed in to: the account's own answer, else what its sessions wrote. */
  const readOwnCodex = async (at: Instant, budget: WindowBudget, terms: ReaderShareTerms): Promise<AdmissionReading> => {
    const asked = await codexAccount(CODEX_REFRESH_AFTER)
    return readCodex(asked === null ? await readSessions() : codexBudgetOf(asked), at, budget, terms)
  }

  const read: NonNullable<BootDependencies['readPoolBudget']> = async (_pool, at, budget, terms, kind, options) => {
    if (budget.shape !== 'window') return { kind: budget.shape === 'seat' ? 'not-required' : 'unavailable' }
    if (budget.reader !== undefined) {
      const reading = await windows.read(budget.reader, options)
      // No answer yet or at all, or one its own reader calls stale: Codex can be asked itself, any other pool waits.
      if (reading === null || reading === 'pending' || 'refused' in reading || reading.stale === true) {
        const own = kind === 'codex' ? await readOwnCodex(at, budget, terms) : null
        if (own?.kind === 'reading') return own
        return { kind: 'unavailable', ...(reading !== null && typeof reading === 'object' && 'refused' in reading ? { detail: reading.refused } : {}) }
      }
      // A figure too old to admit a row is stale whether or not the reader says so.
      if (kind === 'codex' && at - reading.readAt > MAX_READING_AGE_MS) {
        const own = await readOwnCodex(at, budget, terms)
        if (own.kind === 'reading') return own
      }
      const evaluated = readerPoolReading(reading, at, { ...terms, pace: budget.pace }, budget.ceilingPct)
      if (evaluated.percent === null) return { kind: 'unavailable', detail: 'every window in the answer is past its reset' }
      return {
        kind: 'reading',
        percent: Number(evaluated.percent),
        paceGap: evaluated.paceGap,
        readAt: reading.readAt,
        ...('windows' in reading ? {} : { resetsAt: reading.weekResetsAt }),
        ...(evaluated.held === undefined ? {} : { heldBy: evaluated.held }),
        ...(evaluated.window === undefined ? {} : { window: evaluated.window }),
      }
    }
    if (kind === 'codex') return readOwnCodex(at, budget, terms)
    return { kind: 'unavailable' }
  }
  return { read, close: windows.close }
}

type MakeSessionInput = {
  readonly run: ReturnType<typeof runId>
  readonly now: ReturnType<typeof instant>
  readonly stateRootPath: string
  readonly name: string
  readonly laneName: string
  readonly config: Awaited<ReturnType<typeof readConfig>>
  readonly home: string
  readonly seed: ReturnType<typeof seedFor>
  readonly log: HeldEventLog
  readonly stateProjection: Awaited<ReturnType<FileEventLog['replay']>>
  readonly claims: Awaited<ReturnType<typeof claimRun>>
  readonly locks: MachineLocks
  readonly totalLimit: number
  /** Weekly runs use the schedule's caps throughout the occurrence. */
  readonly scheduledCaps?: Readonly<Record<string, number>>
  readonly clock: () => number
  readonly readPoolBudget: BootDependencies['readPoolBudget']
  /** Stops any reader command still running. */
  readonly closePoolReads: () => void
  readonly codexAccount: CodexAccountReader
  readonly readCodexModels: CodexModelsReader
  readonly measureDisk: FreeDiskReader
  readonly hostPlacementForTask?: BootDependencies['hostPlacementForTask']
  readonly onHostSelected?: BootDependencies['onHostSelected']
  readonly mayStart: BootDependencies['mayStart'] | undefined
  readonly pullRequests: PullRequestLister
  readonly taskAdapters: Partial<Record<TaskAgentKind, IntegrationAdapter>>
  readonly sendPrompt: NonNullable<BootDependencies['sendPrompt']>
  readonly routeHelpers: boolean
  readonly observePane: NonNullable<BootDependencies['observePane']>
  readonly paneLook: () => PaneLook
  readonly sendKeys?: BootDependencies['sendKeys']
  readonly hasTaskPane: NonNullable<BootDependencies['hasTaskPane']>
  readonly reportBack: PollableReportBack
  readonly closeWorkspace: NonNullable<DaemonTaskRuntime['cleanupTask']>
  readonly probeHarness: NonNullable<BootDependencies['probeHarness']>
  readonly mergeCycle: {
    readonly hosted: HostedReader
    readonly branchOf: BranchReader
    readonly run: MergeCommandRunner
    readonly intervalMs: number
  }
  readonly gitRunner: GitCommandRunner
  readonly hosts?: HostSteps
  /** Where the status line drops each pane's payload (`statusDropDir`). */
  readonly statusDrop: string
  /** Runs herdr for routed prompts and helpers; `BootDependencies.herdrRun`, or the `herdr` command. */
  readonly herdrRun: HerdrRun
  /** The pane a named agent runs in, from herdr. */
  readonly paneOf: (name: string) => string | null
}

function sessionTaskRuntime(
  runtime: DaemonTaskRuntime, input: MakeSessionInput, meter: ReturnType<typeof usageMeterFor>,
  log: FileEventLog, seed: RunState, clock: () => number,
): DaemonTaskRuntime {
  return {
    ...runtime,
    paneSeen: meter.paneSeen,
    liveDollars: meter.liveDollars,
    readLimit: limitReaderFor({ codexAccount: input.codexAccount, readPoolBudget: input.readPoolBudget, replay: () => log.replay(seed), clock }),
    ...(input.sendKeys === undefined ? {} : { sendKeys: input.sendKeys }),
    ...input.hosts?.task((event) => log.append(event)),
  }
}

async function makeSession(input: MakeSessionInput): Promise<DaemonSession> {
  const {
    run, now, stateRootPath, name, laneName, config, home, seed, log, stateProjection, claims,
    locks, totalLimit, clock, readPoolBudget, measureDisk, pullRequests, taskAdapters, sendPrompt, observePane, paneLook, routeHelpers,
    closeWorkspace, hasTaskPane, probeHarness, hostPlacementForTask, onHostSelected,
  } = input
  const mergeSchedule: MergeSchedule = { store: fileMergeCycleStore(stateRootPath, name, String(run)), lastAt: undefined, halted: false }
  const controlDir = resolve(stateRootPath, name, 'control')
  const sources = sourceReaders(config.sources ?? [], clock)
  const stateSeed = EMPTY_RUN_STATE(seed)
  let currentState = stateProjection
  let closed = false
  const merging = sessionMerging(mergeSchedule, input, () => currentState, async () => {
    currentState = await log.replay(stateSeed)
    return currentState
  }, () => closed || mergeSchedule.halted, recap =>
    publishRecap(log, stateSeed, stateRootPath, name, run, clock, recap, config.folder, input.gitRunner, config.scope.vault, recordDeferredFault))
  let admissionPoolCaps: Readonly<Record<string, number>> | undefined = input.scheduledCaps
  const reportedMalformedLogs = new Set<string>()
  const siblingReads: SiblingReads = new Map(), looked: LastLook = {}, proposeStuck = stuckProposals({ log, folder: config.folder, clock, locks })
  const decideWithSharedCapacity = async (proposed?: Decided, overrides?: Readonly<Record<string, number>>) => {
    const poolCaps = overrides ?? input.scheduledCaps ?? await regularPoolCaps(config.folder, laneName)
    const result = await decideWithInstanceCapacity({
      locks, stateRootPath, name, run, laneName, config, home, seed, log, clock, readPoolBudget, readCodexModels: input.readCodexModels, measureDisk, pullRequests,
      paneLook, totalLimit, reportedMalformedLogs, siblingReads, looked, hasAgent: input.hasTaskPane, ...(hostPlacementForTask === undefined ? {} : { hostPlacementForTask }),
      poolCaps, ...(proposed === undefined ? {} : { proposed }),
    })
    currentState = result.state
    admissionPoolCaps = poolCaps
    return result.decision
  }
  const decideAfterProbe = async (proposed?: Decided, poolCaps?: Readonly<Record<string, number>>) => {
    await probeAndClearStartFault(log, stateSeed, clock, probeHarness)
    return decideWithSharedCapacity(proposed, poolCaps)
  }
  const meter = usageMeterFor(log, stateSeed, clock, input, config.chat.spendShare ?? DEFAULT_CHAT_SPEND_SHARE)
  const route: DeskRoute = { sendPrompt, routeHelpers, run: input.herdrRun, home, chatOverShare: meter.chatOverShare }
  const { wakeHook, wakeLaneOnce, askIdlePools } = runPaneWakes({ log, seed: stateSeed, clock, run, name, config, laneName, controlDir, stateRootPath, route })
  const readInputs = sessionInputReader(input, controlDir, stateSeed, wakeLaneOnce, sources)
  const baseRuntime = taskRuntimeFor(taskAdapters, clock, log, stateSeed, sendPrompt, observePane, hasTaskPane, config, closeWorkspace, name, run, stateRootPath, route, wakeHook)
  const taskRuntime = sessionTaskRuntime(baseRuntime, input, meter, log, stateSeed, clock)
  const reports = await blockedReportsFor(input, () => currentState)
  return {
    run,
    now,
    log,
    ...(input.hosts === undefined ? {} : { hosts: input.hosts }),
    laneClaim: claims.lane,
    runClaim: claims.run,
    get state() { return currentState },
    async readInputs() { const result = await readInputs(); currentState = result.state; return result },
    nextDecision: () => deferOnFailure(decideAfterProbe, deferredDecision, log, clock, 'admission decision'),
    admit: (decision, poolCaps) => deferOnFailure(
      () => decideAfterProbe(decision, poolCaps), deferredDecision, log, clock, 'pool admission'),
    async observeTasks() { currentState = await observeSessionTick(log, stateSeed, taskRuntime, clock, meter, reports.paneWaits, proposeStuck) },
    reportBlocked: reports.standing,
    async dispatch(decision) {
      return deferOnFailure(async () => {
        const poolCaps = admissionPoolCaps
        const result = await dispatchWithInstanceCapacity({
          locks, stateRootPath, name, run, laneName, config, home, seed, log, clock,
          paneLook, totalLimit,
          readPoolBudget, readCodexModels: input.readCodexModels, measureDisk, ...(poolCaps === undefined ? {} : { poolCaps }),
          ...(hostPlacementForTask === undefined ? {} : { hostPlacementForTask }),
          reportedMalformedLogs, siblingReads,
          decision, taskRuntime, publish: merging.publish,
          beforeStart: beforeStartFor(config, input.mergeCycle.hosted, mergeSchedule.store, onHostSelected, input.mayStart),
        })
        currentState = await finishAtCutoff(result.state, log, stateSeed, clock, controlDir) ?? await askIdlePools(result.state, poolCaps)
        return result.outcome
      }, () => 'deferred', log, clock, 'task dispatch')
    },
    mergeCycle: merging.poll,
    haltMerging() { mergeSchedule.halted = true },
    async settleWorkspace() {
      currentState = await settleWorkspaceAtRunEnd(log, stateSeed, config.folder, clock, input.gitRunner)
    },
    async close() { if (!closed) { closed = true; sources.close(); input.closePoolReads(); try { await merging.wait(); await log.close() } finally { await claims.release() } } },
  }
}

function sessionInputReader(
  input: MakeSessionInput, controlDir: string, seed: RunState, wakeLaneOnce: () => Promise<void>, sources: ReturnType<typeof sourceReaders>,
) {
  const { log, stateRootPath, name, clock, config, laneName, home, closeWorkspace, readPoolBudget } = input
  const queueReads: QueueReads = new Map()
  const refreshCodex = async (state: RunState): Promise<RunState> => {
    if (readPoolBudget === undefined || state.phase === 'reporting' || (state.phase === 'idle' && state.startedAt !== null)) return state
    const now = instant(clock())
    const changed = await recordCodexPools({
      log, state, now, terms: shareTermsOf(state, now), readAccount: input.codexAccount, maxAge: CODEX_REFRESH_AFTER,
      readPool: (pool, at, budget, terms, kind) => readPoolBudget(pool, at, budget, terms, kind, readAfresh(pool, state, at)),
    })
    return changed ? log.replay(seed) : state
  }
  return async () => {
    const result = await readSessionInputs(log, seed, controlDir, stateRootPath, name, clock, config, laneName, home, input.locks, closeWorkspace, sources, input.hosts, queueReads)
    const state = await deferOnFailure(() => refreshCodex(result.state), () => result.state, log, clock, 'Codex budget read')
    // The wake reads both the loaded queue and the current account budget.
    await deferOnFailure(wakeLaneOnce, () => undefined, log, clock, 'lane wake')
    return { ...result, state }
  }
}

async function blockedReportsFor(
  input: Pick<MakeSessionInput, 'log' | 'run' | 'stateRootPath' | 'name' | 'reportBack' | 'clock'>,
  currentState: () => RunState,
) {
  const { log, run, stateRootPath, name, reportBack, clock } = input
  const { delivered, path } = await openReportBackReceipts(stateRootPath, name, run)
  const expiries = await openResetExpiryReceipts(stateRootPath, name)
  const standing = async (): Promise<void> => {
    const state = currentState()
    await deliverBlockedReports(log, run, name, state, delivered, reportBack, path)
    const notice = resetExpiryNotice(state.codexAccount, instant(clock()))
    if (notice !== null) await reportOnce('codex-reset', notice.receipt, notice.body, name, expiries.delivered, reportBack, expiries.path)
  }
  return {
    standing,
    paneWaits: async () => {
      const escalations = paneWaits(await log.events()).escalations
      if (!escalations.some(event => !delivered.has(String(event.id)))) return
      await flushQueuedChatReports(reportBack)
      for (const event of escalations) {
        await reportOnce(String(run), String(event.id), paneWaitReport(run, event), name, delivered, reportBack, path)
      }
    },
  }
}

/** Keep periodic cycles and the recap's final repair assessment from overlapping. */
function sessionMerging(
  schedule: MergeSchedule,
  input: Pick<MakeSessionInput, 'clock' | 'config' | 'mergeCycle'>,
  state: () => RunState,
  replay: () => Promise<RunState>,
  halted: () => boolean,
  publishRecap: (recap: string) => Promise<RunState>,
) {
  let merging: ReturnType<typeof dueMergeCycle> | undefined
  let preparingRecap = false
  const deferredRepairs = new Set<string>()
  const merge = (recap = false) => {
    merging ??= dueMergeCycle(schedule, state, input, halted, recap)
      .finally(() => { merging = undefined })
    return merging
  }
  return {
    poll: async (): ReturnType<DaemonSession['mergeCycle']> => preparingRecap ? { skipped: 'not-due' } : merge(),
    wait: () => merging,
    async publish(recap: string): Promise<RunState> {
      preparingRecap = true
      try {
        await merging
        const current = await replay()
        if (current.recap !== null || halted()) return current
        if (await repairAssessmentNeeded(input.config.merge, schedule, current)) {
          const result = await merge(true)
          if ('skipped' in result && result.skipped === 'failed') return current
          if (current.stopped === null) {
            const unadmitted = (await schedule.store.repairs!()).filter(plan =>
              !plan.reason && !deferredRepairs.has(plan.id) && !current.queue.some(task => task.id === plan.id))
            // Give the next input pass a chance to load a repair just queued at the reporting boundary.
            if (unadmitted.length > 0) {
              for (const plan of unadmitted) deferredRepairs.add(plan.id)
              return current
            }
          }
        }
        return halted() ? current : await publishRecap(recap)
      } finally {
        preparingRecap = false
      }
    },
  }
}

async function repairAssessmentNeeded(merge: MakeSessionInput['config']['merge'], schedule: MergeSchedule, state: RunState) {
  if (Object.keys(merge ?? {}).length === 0) return false
  if ((await schedule.store.repairs!()).length > 0) return true
  const baselines = await schedule.store.baselines!()
  return state.sentinels.some(sentinel => baselines[String(sentinel.task)]?.result === 'failed')
}

/**
 * The session's usage meter: the panes herdr answered for on this tick's observation, read
 * against the status drop once the tick has observed them all. A failed read is a deferred fault.
 *
 * It also keeps the night's spend. Once a task pane has spent, it reads the chat pane's and
 * the run pane's payloads too, and `chatOverShare` says when the chat's share is past `limit`.
 */
function usageMeterFor(
  log: FileEventLog, seed: RunState, clock: () => number,
  input: Pick<MakeSessionInput, 'statusDrop' | 'paneOf' | 'name'>, limit: number,
) {
  const seen = new Map<PaneId, PaneState>()
  const resetMovedSaid = new Set<Instant>()
  const tasks = taskSpendFor(log, dropReader(input.statusDrop))
  const readDrop = tasks.readDrop
  const spend = new NightSpend()
  const names = namesFor(input.name)
  /** Herdr is asked where the chat and the run pane are once a minute, not on every one-second tick. */
  const panes = new Map<string, { readonly pane: string | null; readonly at: number }>()
  const payloadOf = async (agent: string) => {
    const known = panes.get(agent)
    const fresh = known !== undefined && clock() - known.at < 60_000
    const pane = fresh ? known.pane : input.paneOf(agent)
    if (!fresh) panes.set(agent, { pane, at: clock() })
    return pane === null ? null : readDrop(paneId(pane))
  }
  return {
    startTick: () => { seen.clear(); tasks.startTick() },
    liveDollars: tasks.liveDollars,
    paneSeen: (pane: PaneId, working: boolean) => { seen.set(pane, working ? 'working' : 'idle') },
    chatOverShare: () => spend.taskSpent() && (spend.share() ?? 0) > limit,
    read: async (state: RunState): Promise<RunState> => {
      try {
        const now = instant(clock())
        const append = (event: EventDraft) => log.append(event)
        let appended = await meterUsage({ state, panes: seen, readDrop, now, append, resetMovedSaid, spend })
        appended += await tasks.measure(state, now)
        if (spend.taskSpent()) {
          appended += await meterChatShare({
            state, spend, chat: await payloadOf(names.chatPane), others: [await payloadOf(names.runPane)], limit, now, append,
          })
        }
        return appended === 0 ? state : await log.replay(seed)
      } catch (error) {
        await recordDeferredFault(log, clock, 'usage meter', error)
        return log.replay(seed)
      }
    },
  }
}

export type MergeSchedule = { readonly store: ReturnType<typeof fileMergeCycleStore>; lastAt: number | undefined; halted: boolean }

/** Run one merge cycle when the interval has passed. A failed cycle waits for the next one; it must not end the run. */
export async function dueMergeCycle(
  schedule: MergeSchedule,
  state: () => RunState,
  input: Pick<MakeSessionInput, 'clock' | 'config' | 'mergeCycle'>,
  halted: () => boolean,
  recap = false,
): Promise<MergeCycleReport | { readonly skipped: 'not-due' | 'failed' }> {
  const at = input.clock()
  if (!recap && schedule.lastAt !== undefined && at - schedule.lastAt < input.mergeCycle.intervalMs) return { skipped: 'not-due' }
  schedule.lastAt = at
  try {
    const recapOnly = recap && state().stopped !== null
    return await runMergeCycle({
      recapOnly, state: state(), folder: input.config.folder, merge: input.config.merge, hosted: input.mergeCycle.hosted,
      branchOf: input.mergeCycle.branchOf, store: schedule.store, run: input.mergeCycle.run, now: input.clock,
      halted: () => halted() || (!recapOnly && state().stopped !== null),
    })
  } catch (error) {
    await schedule.store.journal({ at, failed: errorDetails(error) }).catch(() => undefined)
    return { skipped: 'failed' }
  }
}

const START_FAULT_PROBE_INTERVAL_MS = 5_000
const START_FAULT_PROBE_MAX_INTERVAL_MS = 60_000
async function probeAndClearStartFault(
  log: FileEventLog,
  seed: RunState,
  clock: () => number,
  probeHarness: () => Promise<void>,
): Promise<void> {
  const failures = foldStartFailures(await log.events())
  if (!failures.harnessFault) return
  const now = clock()
  const interval = Math.min(START_FAULT_PROBE_INTERVAL_MS * 2 ** failures.probeFailures, START_FAULT_PROBE_MAX_INTERVAL_MS)
  if (now - failures.lastProbeAt < interval) return
  try { await probeHarness() }
  catch (error) { await recordDeferredFault(log, clock, 'task start fault probe', error); return }
  if (!foldStartFailures(await log.events()).harnessFault) return
  const cleared = await log.append({
    at: instant(now), kind: 'fault.cleared', why: 'Herdr answered the periodic start-failure probe',
  })
  const afterClear = await log.replay(seed)
  if (afterClear.phase !== 'dispatching') {
    await log.append({
      at: instant(now), kind: 'phase.entered', from: afterClear.phase, phase: 'dispatching',
      origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: cleared.id,
    })
  }
}

function deferredDecision(): Decided {
  return { phase: 'dispatching', events: [], commands: [] }
}

async function deferOnFailure<T>(
  attempt: () => Promise<T>, deferred: () => T, log: FileEventLog, clock: () => number, operation: string,
): Promise<T> {
  try {
    return await attempt()
  } catch (error) {
    await recordDeferredFault(log, clock, operation, error)
    return deferred()
  }
}

async function recordDeferredFault(log: EventLog, clock: () => number, operation: string, error: unknown): Promise<void> {
  const failure = errorDetails(error)
  try {
    await log.append({
      at: instant(clock()), kind: 'daemon.fault_observed', operation,
      message: failure.message,
      ...(failure.code === undefined ? {} : { code: failure.code }),
    })
  } catch { /* the run log may be the fault; the daemon still defers this tick */ }
}

function errorDetails(error: unknown): { readonly message: string; readonly code?: string } {
  const message = error instanceof Error ? error.message : String(error)
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined
  return { message, ...(code === undefined ? {} : { code }) }
}

/**
 * The run pane's prompts. `queue-empty` keeps its own hook; every other kind the decision asks
 * for goes through `runPromptWake`, and the lane's wake is sent on the run's first
 * tick until it lands or its tries are spent.
 */
function runPaneWakes(input: {
  readonly log: FileEventLog
  readonly seed: RunState
  readonly clock: () => number
  readonly run: ReturnType<typeof runId>
  readonly name: string
  readonly config: Awaited<ReturnType<typeof readConfig>>
  readonly laneName: string
  readonly controlDir: string
  readonly stateRootPath: string
  readonly route: DeskRoute
}) {
  const { log, seed, clock, run, name, config, laneName, controlDir, stateRootPath, route } = input
  const prompts = { preamble: config.prompts?.assistant, skills: config.prompts?.skills, fragments: config.prompts?.fragments }
  const queueEmpty = {
    log, seed, clock, run: String(run), name, prompts,
    context: { folder: config.folder, lane: laneName, controlDir },
  }
  const queueEmptyHook = queueEmptyWake({
    ...queueEmpty, send: (body) => sendRenderedPrompt({ config, prompt: 'queue-empty', body, task: null, name, route }),
  })
  const idlePoolHook = idlePoolWake({
    ...queueEmpty, send: (body) => sendRenderedPrompt({ config, prompt: 'queue-empty', body, task: null, name, route, toHelper: true }),
  })
  const runPrompt = runPromptWake({
    log, seed, clock, name,
    context: { folder: config.folder, lane: laneName, controlDir, recapPath: resolve(stateRootPath, name, 'recaps', `${String(run)}.json`), ...prompts, role: runnerRoleBounds(name) },
    send: (prompt, body) => {
      const send = (text: string) => sendRenderedPrompt({ config, prompt, body: text, task: null, name, route })
      return prompt === laneWake
        ? withWakeNotes(join(stateRootPath, name), laneName, notes => send(wakeWithNotes(body, notes)),
          error => recordDeferredFault(log, clock, 'wake note read', error))
        : send(body)
    },
  })
  const laneWake = wakeFor(laneName)
  let laneWoken = false
  return {
    /** Ask once, through a helper, about each pool `idlePoolAsks` names; the state after the asks. */
    askIdlePools: async (state: RunState, poolCaps: Readonly<Record<string, number>> | undefined): Promise<RunState> => {
      const pools = idlePoolAsks(withAdmissionCaps(state, poolCaps), instant(clock()))
      for (const pool of pools) await idlePoolHook(pool)
      return pools.length === 0 ? state : log.replay(seed)
    },
    wakeHook: async (prompt: PromptKind): Promise<boolean> => prompt === 'queue-empty' ? (await queueEmptyHook(), true) : runPrompt(prompt),
    wakeLaneOnce: async (): Promise<void> => {
      if (laneWoken) return
      await runPrompt(laneWake)
      laneWoken = !mayPut(await log.replay(seed), laneWake)
    },
  }
}

/** How a desk prompt reaches the desk: herdr's own routing, or a test's injected `sendPrompt`. */
type DeskRoute = {
  readonly sendPrompt: NonNullable<BootDependencies['sendPrompt']>
  /** False when a test injected `sendPrompt`: it stands for herdr, helpers included. */
  readonly routeHelpers: boolean
  readonly run: HerdrRun
  readonly home: string
  /** The chat pane is past its share of the night's spend, so every desk prompt goes to a helper. */
  readonly chatOverShare: () => boolean
}

async function sendRenderedPrompt(input: {
  readonly config: Awaited<ReturnType<typeof readConfig>>
  readonly prompt: PromptKind
  readonly body: string
  readonly task: string | null
  readonly name: string
  readonly route: DeskRoute
  /** This prompt goes to a helper whatever the share says: the idle-pool ask. */
  readonly toHelper?: boolean
}): Promise<string> {
  const { route } = input
  const toHelper = input.toHelper === true || route.chatOverShare()
  if (!route.routeHelpers) {
    const target = toHelper ? String(helperName(agentName(input.name), helperSlugFor(input.prompt, input.task), input.prompt)) : namesFor(input.name).runPane
    await route.sendPrompt(target, input.body)
    return target
  }
  return sendRoutedPrompt({
    config: input.config, run: route.run, prompt: input.prompt, body: input.body, task: input.task, home: route.home, toHelper,
  })
}

async function observeSessionTick(
  log: FileEventLog, seed: RunState, runtime: DaemonTaskRuntime, clock: () => number,
  meter: ReturnType<typeof usageMeterFor>, reportPaneWaits: () => Promise<void>,
  proposeStuck: (state: RunState) => Promise<void>,
): Promise<RunState> {
  meter.startTick()
  const state = await meter.read(await observeTasksSafely(log, seed, runtime, clock))
  await reportPaneWaits()
  await proposeStuck(state)
  return state
}

async function observeTasksSafely(
  log: FileEventLog, seed: RunState, runtime: DaemonTaskRuntime, clock: () => number,
): Promise<RunState> {
  try { return await observeSessionTasks(log, seed, runtime) }
  catch (error) {
    await recordDeferredFault(log, clock, 'task observation', error)
    return log.replay(seed)
  }
}

/** What the log says of the run's end and its faults, which the loop asks on every tick. */
const standingIn = eventFold<Event, {
  ended: boolean
  /** Each fault raised, by its kind. */
  readonly raised: Map<string, Extract<Event, { readonly kind: 'fault.raised' }>[]>
  /** The last escalation of each prompt, and each prompt sent with the event that caused it. */
  readonly escalated: Map<PromptKind, Extract<Event, { readonly kind: 'fault.escalated' }>>
  readonly sent: Set<string>
}>(() => ({ ended: false, raised: new Map(), escalated: new Map(), sent: new Set() }), (standing, event) => {
  if (event.kind === 'run.ended') standing.ended = true
  if (event.kind === 'fault.raised') {
    const alike = standing.raised.get(event.fault.kind)
    if (alike === undefined) standing.raised.set(event.fault.kind, [event])
    else alike.push(event)
  }
  if (event.kind === 'fault.escalated') standing.escalated.set(event.prompt, event)
  if (event.kind === 'prompt.sent') standing.sent.add(`${event.prompt}\n${String(event.causedBy)}`)
})

/**
 * A fault whose retries are spent reaches `escalating` through `decide` alone, which then asks on every
 * tick. Only the start-failure streak opened an escalation record before asking, so any other fault's
 * question was never sent to the run pane and no answer could land. Open the record the first time.
 */
async function openStandingEscalation(log: FileEventLog, seed: RunState, clock: () => number, prompt: PromptKind) {
  const events = await log.events(), state = await log.replay(seed)
  const standing = state.fault
  if (state.phase !== 'escalating' || state.escalation !== null || standing === null) return { events, state }
  const raised = standingIn(events).raised.get(standing.fault.kind)?.at(-1)
  await log.append({
    at: instant(clock()), kind: 'fault.escalated', prompt,
    origin: { kind: 'core', rule: ruleId('daemon-finish-work') }, causedBy: raised?.id ?? null,
  })
  return { events: await log.events(), state: await log.replay(seed) }
}

/** The escalation question's fault, attempts and window lines: a standing fault's, or the start-failure streak's. */
function escalationFaultSlots(
  opened: RunState['fault'],
  events: Awaited<ReturnType<FileEventLog['events']>>,
): Pick<PromptSlots, 'fault' | 'attempts' | 'windowLeft'> {
  if (opened === null) {
    return {
      fault: 'Three task rows in a row failed to start for non-harness causes. The streak does not block queued work.',
      attempts: events.flatMap((event) => event.kind === 'task.start_failed' ? [`${String(event.task)}: ${event.message}`] : [])
        .slice(-3).join('\n'),
      windowLeft: 'not measured for this start-failure streak',
    }
  }
  const detail = 'detail' in opened.fault && typeof opened.fault.detail === 'string' ? `: ${opened.fault.detail}` : ''
  return {
    fault: `${opened.fault.kind}${detail}. Its retries are spent; nothing new starts until this is answered.`,
    attempts: opened.attempts.map((attempt) => `${attempt.what}: ${attempt.result}`).join('\n') || 'none recorded',
    windowLeft: 'not measured for this fault',
  }
}

function taskPromptFor(
  config: Awaited<ReturnType<typeof readConfig>>, name: string,
): NonNullable<DaemonTaskRuntime['taskPrompt']> {
  const prompts = { ...config.prompts, role: taskRoleBounds(name) }
  return (brief, reader, task) => taskPromptText(brief, reader, config.folder, prompts, task)
}

async function rowProgressSince(log: FileEventLog, task: Task['id'], since: number) {
  return (await log.events()).filter((event): event is Extract<Event, { kind: 'progress.seen' }> =>
    event.kind === 'progress.seen' && event.task === task && event.at >= since &&
    (event.signal.kind === 'new-diff-ground' || event.signal.kind === 'new-commit'))
}

/** Log an agent-blocked notice and route it to the owner or their helper. */
function blockedRowNotices(
  log: FileEventLog, clock: () => number, config: Awaited<ReturnType<typeof readConfig>>, name: string, route: DeskRoute,
) {
  const send = (task: Task['id'], body: string, slots: PromptSlots, cause?: PromptCause) =>
    sendPromptOnce({
      append: (event) => log.append(event), clock, prompt: 'agent-blocked', to: namesFor(name).runPane,
      slots: { agent: String(task), ...slots },
      ...(cause === undefined ? {} : { cause }),
      send: () => sendRenderedPrompt({ config, prompt: 'agent-blocked', body, task: String(task), name, route }),
    })
  return {
    async reportUnconfirmedPane(task: Task['id'], message: string) {
      const body = 'Task ' + String(task) + ' may still have an open pane. ' + message +
        ' Its lock stays held until the pane is gone.'
      await send(task, body, { unconfirmedTaskPane: String(task) })
    },
    async reportUnconfirmedClose(task: Task['id'], message: string) {
      const body = 'Review row ' + String(task) + ' expired. ' + message + ' Its lock stays held until the pane is gone.'
      await send(task, body, { expiredReviewTask: String(task) })
    },
    ...idleNotices(log, clock, (task, dialog, cause) => {
      const body = `Task ${String(task)} is idle. It was asked for its status, then to change its approach, and the run saw no work after either. ` +
        `The run has stopped asking. Clear what stops it, or drop the row. Its pane ends with:\n\n${dialog}`
      return send(task, body, { dialog }, cause)
    }),
    async reportRefusedRow(task: Task['id'], pane: PaneId, prompt: RowPrompt, detail: string) {
      const body = `Task ${String(task)} could not take its prompt in pane ${String(pane)}. Its screen shows ${detail}`
      await send(task, body, { failedRowPrompt: prompt, pane: String(pane), dialog: detail })
    },
  }
}

function taskRuntimeFor(
  adapters: Partial<Record<TaskAgentKind, IntegrationAdapter>>,
  clock: () => number,
  log: FileEventLog,
  seed: RunState,
  sendPrompt: NonNullable<BootDependencies['sendPrompt']>,
  observePane: NonNullable<BootDependencies['observePane']>,
  hasTaskPane: NonNullable<BootDependencies['hasTaskPane']>,
  config: Awaited<ReturnType<typeof readConfig>>,
  closeWorkspace: NonNullable<DaemonTaskRuntime['cleanupTask']>,
  name: string,
  run: ReturnType<typeof runId>,
  stateRootPath: string,
  route: DeskRoute,
  wakeHook: (prompt: PromptKind) => Promise<boolean>,
): DaemonTaskRuntime {
  return {
    adapters, agentRepo: config.folder, stateDir: resolve(stateRootPath, name),
    taskPrompt: taskPromptFor(config, name),
    now: clock,
    replay: () => log.replay(seed),
    rowProgress: (task, since) => rowProgressSince(log, task, since),
    startFailureState: async () => foldStartFailures(await log.events()),
    hasTaskPane,
    wakePrompt: async (prompt) => {
      if (prompt !== 'recover-unknown-state') { await wakeHook(prompt); return }
      const { events, state } = await openStandingEscalation(log, seed, clock, prompt)
      const { escalated, sent } = standingIn(events)
      const escalation = escalated.get(prompt)
      if (escalation === undefined || sent.has(`${prompt}\n${String(escalation.id)}`)) return
      const recent = events.slice(-50)
      const slots: PromptSlots = {
        now: new Date(clock()).toISOString(),
        runId: String(state.runId ?? run),
        state: state.phase,
        // The streak's record names no cause; one opened by openStandingEscalation names the fault it escalates.
        ...escalationFaultSlots(escalation.causedBy !== null ? state.fault : null, events),
        outstanding: [
          ...state.queue.filter((task) => !state.started.includes(task.id)).map((task) => `queued: ${String(task.id)}`),
          ...state.running.map((item) => `running: ${String(item.task.id)}`),
        ].join('\n') || 'none',
        eventCount: String(recent.length),
        events: JSON.stringify(recent, null, 2),
        answerPath: resolve(stateRootPath, name, 'control', `${String(escalation.id)}.json`),
        promptId: String(escalation.id),
      }
      const rendered = render(promptFor(prompt), slots)
      await sendPromptOnce({
        append: (event) => log.append(event), clock, prompt, to: namesFor(name).runPane, slots,
        cause: { origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: escalation.id },
        send: () => sendRenderedPrompt({
          config, prompt, body: rendered.body, name, route,
          task: state.fault?.fault !== undefined && 'task' in state.fault.fault ? String(state.fault.fault.task) : null,
        }),
      })
    },
    cleanupTask: closeWorkspace, events: () => log.events(),
    sendPrompt,
    ...blockedRowNotices(log, clock, config, name, route),
    observePane,
    readSentinels: async () => readSentinels(log, await log.replay(seed), {
      sentinelsDir: resolve(stateRootPath, name, 'sentinels'), legacyDoneDir: legacyDoneDir(config.folder), reviewFolder: config.folder, now: instant(clock()),
      handoffsDir: resolve(stateRootPath, name, 'work', 'handoffs'),
      afterSeen: finishedTaskCleanup(closeWorkspace),
    }),
    supervision: new Map(),
    screens: new Map(),
    paneFaults: new Map(),
    fableEnabled: config.supervision?.fable.enabled === true,
    autonomy: { row: 'normal', lane: 'subscription' },
    billingKinds: Object.fromEntries((config.integrations ?? []).flatMap((integration) =>
      integration.budget === undefined ? [] : [[integration.name, integration.budget.billingKind]],
    )),
  }
}

async function readSessionInputs(
  log: FileEventLog,
  seed: RunState,
  controlDir: string,
  stateRootPath: string,
  name: string,
  clock: () => number,
  config: Awaited<ReturnType<typeof readConfig>>,
  lane: string,
  home: string,
  locks: MachineLocks,
  closeWorkspace: (name: string, pane?: PaneId) => Promise<void>,
  sources: ReturnType<typeof sourceReaders>,
  hosts: HostSteps | undefined,
  queueReads: QueueReads,
): Promise<InputResult> {
  const handoffs = resolve(stateRootPath, name, 'work', 'handoffs')
  const instanceFolder = config.folder
  const rules = config.lanes.find(candidate => candidate.name === lane)!
  const loaded = await loadQueueFiles(log, await log.replay(seed), { folder: instanceFolder, lane, rules, home, handoffs, queueReads, now: instant(clock()) })
  const result = await applyInputs(log, loaded.state, {
    laneRules: rules,
    controlDir,
    sentinelsDir: resolve(stateRootPath, name, 'sentinels'),
    legacyDoneDir: legacyDoneDir(instanceFolder),
    handoffsDir: handoffs,
    reviewFolder: instanceFolder,
    sources,
    now: instant(clock()),
    afterSeen: finishedTaskCleanup(closeWorkspace),
    archiveForeignControl: async (foreignRun, path) => SAFE_RUN_ID.test(foreignRun) &&
      archiveForeignControl({ locks, instance: name, instanceState: join(stateRootPath, name), controlDir }, foreignRun, path),
  })
  const lifted = await hosts?.lift(result.state, (event) => log.append(event))
  const state = lifted ? await log.replay(seed) : result.state
  return { state, applied: result.applied + loaded.added, refused: result.refused + loaded.refused }
}

/**
 * Tell the instance's chat agent, once per fault, that the run has stopped to escalate. A blocked task
 * names its dialog; any other fault reaches `escalating` only once its retries are spent (a harness
 * that stays unreachable is retried six times), and nothing else would tell anyone.
 */
async function deliverBlockedReports(
  log: FileEventLog,
  run: ReturnType<typeof runId>,
  instance: string,
  state: RunState,
  reported: Set<string>,
  reportBack: PollableReportBack,
  receiptPath: string,
): Promise<void> {
  await flushQueuedChatReports(reportBack)
  const standing = state.fault?.fault
  if (state.phase !== 'escalating' || standing === undefined) return
  const raised = standingIn(await log.events()).raised.get(standing.kind) ?? []
  if (standing.kind === 'agent-blocked') {
    for (const event of [...raised]) {
      if (event.fault.kind !== 'agent-blocked' || event.fault.agent !== standing.agent) continue
      const body = `Run ${String(run)} stopped on blocked task ${String(event.fault.agent)}.\n\n${event.fault.dialog}`
      await reportOnce(String(run), String(event.id), body, instance, reported, reportBack, receiptPath)
    }
    return
  }
  const opened = raised.at(-1)
  if (opened === undefined) return
  const detail = 'detail' in standing && typeof standing.detail === 'string' && standing.detail !== '' ? `: ${standing.detail}` : ''
  const body = `Run ${String(run)} is escalating on ${standing.kind}${detail}.\n\nIts retries are spent, so it will not try again on its own.`
  await reportOnce(String(run), String(opened.id), body, instance, reported, reportBack, receiptPath)
}

function paneWaitReport(run: ReturnType<typeof runId>, event: ReturnType<typeof paneWaits>['escalations'][number]): string {
  const minutes = Math.floor(event.waited / mins(1))
  const seconds = Math.floor(event.waited % mins(1) / secs(1))
  const waited = seconds === 0 ? `${minutes} minutes` : `${minutes} minutes ${seconds}s`
  const command = event.command === null ? '' : `\n\nCommand: ${event.command}`
  return `Task ${event.task} in run ${run} has been blocked in pane ${event.pane} for ${waited}.${command}`
}

/** Deliver one run report to chat unless its receipt says it already went. */
async function reportOnce(
  /** What the event id is unique in: its run, or the instance's own notices. */
  scope: string,
  eventId: string,
  body: string,
  instance: string,
  reported: Set<string>,
  reportBack: PollableReportBack,
  receiptPath: string,
): Promise<void> {
  if (reported.has(eventId)) return
  // Event ids count from one in every run, and the chat's reports are the instance's.
  const id = `${scope}-${eventId}`
  if (await reportBack.isSent?.(id) === true) {
    await recordReportBackReceipt(receiptPath, reported, eventId)
    return
  }
  let delivered: boolean
  try {
    delivered = await deliverReportBack({ role: 'chat', instance }, reportBack.resolver, (pane) => reportBack.deliver(pane, body, id))
  } catch {
    return
  }
  if (await reportBack.isWaiting?.(id) === true) return
  if (delivered) await recordReportBackReceipt(receiptPath, reported, eventId)
}

async function recordReportBackReceipt(receiptPath: string, reported: Set<string>, eventId: string): Promise<void> {
  const next = new Set(reported).add(eventId)
  await mkdir(dirname(receiptPath), { recursive: true })
  await replaceFile(receiptPath, `${JSON.stringify({ version: 1, delivered: [...next].sort() }, null, 2)}\n`)
  reported.add(eventId)
}

/** Release a queued chat report when Herdr says the person's chat turn has ended. */
export async function flushQueuedChatReports(
  reportBack: Pick<PollableReportBack, 'flush'>,
): Promise<void> {
  try { await reportBack.flush?.() } catch { /* Keep queued reports for the next poll. */ }
}

async function readReportBackReceipts(path: string): Promise<Set<string>> {
  const text = await readText(path)
  if (text === null) return new Set()
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 ||
      !('delivered' in value) || !Array.isArray(value.delivered) || !value.delivered.every((id) => typeof id === 'string')) {
    throw new Error(`Unreadable report-back receipt file: ${path}`)
  }
  return new Set(value.delivered)
}

async function openReportBackReceipts(
  stateRootPath: string,
  instance: string,
  run: ReturnType<typeof runId>,
): Promise<{ readonly path: string; readonly delivered: Set<string> }> {
  const path = join(stateRootPath, instance, 'report-back-receipts', `${String(run)}.json`)
  return { path, delivered: await readReportBackReceipts(path) }
}

/**
 * The banked resets the desk was warned about. A reset belongs to the account and outlives a run, so
 * these are kept for the instance. A file that cannot be read costs a repeated warning, never the run.
 */
async function openResetExpiryReceipts(
  stateRootPath: string,
  instance: string,
): Promise<{ readonly path: string; readonly delivered: Set<string> }> {
  const path = join(stateRootPath, instance, 'reset-expiry-receipts.json')
  return { path, delivered: await readReportBackReceipts(path).catch(() => new Set<string>()) }
}

/**
 * Why a run that reaches Idle ended. Read before `run.ended` lands: its fold
 * clears `stopped` and `overran`, so the answer is gone from the state after.
 *
 * The lane's line is judged at `reportedAt`, when the run turned to its recap. The recap
 * can outlast the age at which a pool's figure stops counting, and that pool still closed the lane.
 */
export function outcomeOfEndedRun(state: RunState, now: Instant, reportedAt: Instant = now, wasStuck = false): RunOutcome {
  if (state.stopped !== null) return 'stopped'
  if (state.overran !== null) return 'overran'
  if (wasStuck) return 'stuck'
  if (laneEnded(state, reportedAt)) return 'lane-ended'
  if (state.deadline !== null && now > state.deadline) return 'deadline-passed'
  return 'finished'
}

/** The daemon records `run.ended` when the decision core moves a run to Idle. */
async function recordRunEnd(log: FileEventLog, state: RunState, at: Instant, controlDir: string): Promise<void> {
  const events = await log.events()
  const lastEnd = events.findLastIndex(event => event.kind === 'run.ended')
  const firstClaim = events.findIndex((event, index) => index > lastEnd && event.kind === 'run.claimed')
  if (firstClaim !== -1) {
    // Reporting drops the escalation. Keep the stuck transition across successor claims.
    const wasStuck = events.some((event, index) => index > firstClaim && event.kind === 'phase.entered' && event.phase === 'stuck')
    const reported = state.phase === 'reporting' ? events.findLast((event) => event.kind === 'phase.entered' && event.phase === 'reporting') : undefined
    await log.append({
      kind: 'run.ended',
      outcome: outcomeOfEndedRun(state, at, reported?.at, wasStuck),
      at,
      origin: { kind: 'core', rule: ruleId('daemon-finish-work') },
      causedBy: state.recent.at(-1)?.id ?? null,
    })
  }
  // No run reads this run's control files again, so they leave the folder the next run scans.
  if (state.runId !== null) await archiveControlFiles(controlDir, String(state.runId))
}

/** End in the poll that publishes the recap, never before it, so no failure or restart can hide unfinished rows. */
async function finishAtCutoff(
  state: RunState, log: FileEventLog, seed: RunState, clock: () => number, controlDir: string,
): Promise<RunState | null> {
  const at = instant(clock())
  if (state.phase === 'idle' || state.recap === null || !pastCutoff(state, at)) return null
  const end = decide(state, at)
  if (end.phase !== 'idle') return null
  for (const event of end.events) await log.append(event)
  await recordPhaseTransition(log, state, end, at, controlDir)
  return log.replay(seed)
}

async function recordPhaseTransition(log: FileEventLog, state: RunState, decision: Decided, at: Instant, controlDir: string): Promise<void> {
  if (decision.phase === state.phase) return
  // Ended first: a crash between the two writes then costs a phase line, not the ending.
  if (decision.phase === 'idle') await recordRunEnd(log, state, at, controlDir)
  await log.append({
    kind: 'phase.entered',
    at,
    from: state.phase,
    phase: decision.phase,
    origin: { kind: 'core', rule: ruleId('daemon-finish-work') },
    causedBy: state.recent.at(-1)?.id ?? null,
  })
}

function gitRunnerFor(env: Readonly<Record<string, string | undefined>>): GitCommandRunner {
  return (command, args, cwd) => new Promise<GitCommandResult>((resolve) => {
    execFile(command, [...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr })
        return
      }
      const code = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1
      resolve({ code, stdout: stdout ?? '', stderr: stderr || error.message })
    })
  })
}

async function decisionWithAdmission(
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  at: Instant,
  config: Awaited<ReturnType<typeof readConfig>>,
  laneName: string,
  readPoolBudget: BootDependencies['readPoolBudget'],
  log: FileEventLog,
  proposed?: Decided,
  poolCaps?: Readonly<Record<string, number>>,
  sharedActive?: ActiveCapacity[],
  totalLimit = defaultSchedulerCaps.total,
  recordRefusals = true,
  measureDisk: FreeDiskReader = freeDiskBytes,
  hostPlacementForTask?: BootDependencies['hostPlacementForTask'],
  /** Reads the clock again at admission, after the awaited gates; absent, `at` stands. */
  clock?: () => number,
  readCodexModels?: CodexModelsReader,
): Promise<Decided & { readonly hostSelections?: ReadonlyMap<string, string> }> {
  if (proposed !== undefined && laneEnded(state, at)) return withoutStarts(proposed)
  const base = sharedActive ?? activeCapacityFor(state, config)
  // One read of the log covers every pass's "already refused?": a refused row is set aside, so none asks twice.
  let logged: ReturnType<FileEventLog['events']> | undefined
  const priorEvents = () => (logged ??= log.events())
  const admit = (decision: Decided, active: ActiveCapacity[]) => admitDecision(
    state, at, config, laneName, readPoolBudget, log, decision, poolCaps, active, totalLimit, recordRefusals, measureDisk,
    priorEvents, hostPlacementForTask, clock, readCodexModels,
  )
  const startsIn = (decided: Decided): number => decided.commands.filter((command) => command.kind === 'start-task').length
  let active = [...base]
  let best = await admit(proposed ?? decide(state, at), active)
  // A row a pool refuses never held a seat, but `decide` gave it one: with the lane's seats all taken by rows
  // the pools then turned away, every later row read `at-the-lane-cap`. Decide again with those rows set aside
  // while a pass still turns away new ones: a whole pass of refusals says nothing about the rows behind it.
  // It ends because every pass sets at least one more queued row aside. Keep the earliest pass that starts the
  // most. With no seat left under the total limit, no row can start, so do not walk the queue.
  // A proposed decision (the weekly route) is not remade.
  const setAside = new Set<string>()
  let last = best
  while (proposed === undefined && startsIn(best.decided) < totalLimit - base.length) {
    const fresh = [...last.refused].filter((task) => !setAside.has(task))
    if (fresh.length === 0) break
    for (const task of fresh) setAside.add(task)
    const retry = [...base]
    last = await admit(decide({ ...state, admissionRefused: [...setAside].map(taskId) }, at), retry)
    if (startsIn(last.decided) <= startsIn(best.decided)) continue
    best = last
    active = retry
  }
  sharedActive?.splice(0, sharedActive.length, ...active)
  return best.decided
}

/** One pass of admission over a decision's starts: the decision with the starts a pool refused taken out, and which they were. */
async function admitDecision(
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  at: Instant,
  config: Awaited<ReturnType<typeof readConfig>>,
  laneName: string,
  readPoolBudget: BootDependencies['readPoolBudget'],
  log: FileEventLog,
  decision: Decided,
  poolCaps: Readonly<Record<string, number>> | undefined,
  active: ActiveCapacity[],
  totalLimit: number,
  recordRefusals: boolean,
  measureDisk: FreeDiskReader,
  priorEvents: () => ReturnType<FileEventLog['events']>,
  hostPlacementForTask?: BootDependencies['hostPlacementForTask'],
  clock?: () => number,
  readCodexModels?: CodexModelsReader,
): Promise<{ readonly decided: Decided; readonly refused: ReadonlySet<string> }> {
  const commands = [] as Decided['commands'][number][]
  const refused = new Set<string>()
  const hostSelections = new Map<string, string>()
  for (const command of decision.commands) {
    if (command.kind !== 'start-task') { commands.push(command); continue }
    const task = state.queue.find((candidate) => candidate.id === command.task)
    if (task === undefined) { commands.push(command); continue }
    if (heldAtClaim(state, task)) { refused.add(command.task); continue }
    if (!(await folderExists(String(task.cwd ?? config.folder))) || await pathsBlockStart(state, task, commands, config.folder)) { refused.add(command.task); continue } // Ask the disk too: a proposed start names held rows.
    const chainIndex = command.chainIndex ?? command.routing?.chainIndex ?? 0
    const eligible = pinnedChainFor(task, state.taskAgents, state.taskKind ?? 'claude', state.pools)[chainIndex]
    const selected = eligible ?? {}
    const pool = command.pool ?? selected.pool ?? selected.kind ?? state.taskKind ?? 'claude'
    const model = await resolveRowModel(task, state, command, eligible, config, readCodexModels)
    const start = 'model' in model ? { ...command, model: model.model } : undefined
    const { family, familyLimit } = familyAdmission(start?.model, laneName, config)
    const kind = selected.kind ?? TASK_AGENT_KINDS.find((candidate) => candidate === state.taskKind) ??
      (pool === 'claude' ? 'claude' : undefined)
    const poolAdmissions = await poolAdmissionsFor({ pool, ...(kind === undefined ? {} : { kind }), state, at, readPoolBudget })
    const disk = task.largeOutput === true ? await observeDisk(measureDisk, task.cwd ?? config.folder) : undefined
    const effortWhy = start === undefined || readCodexModels === undefined ? null
      : await codexEffortWhyFor(task, state, start, readCodexModels)
    // Sample hosts and read the clock last, so the sample ages across every gate this pass awaited.
    const hostPlacement = hostPlacementForTask?.(task, state)
    const admittedAt = clock === undefined ? at : instant(clock())
    // Every start passes here, at admission and again at launch, whichever route proposed it.
    if (!finishesBy(task, admittedAt, state.deadline)) { refused.add(command.task); continue }
    const result = await admitStart({
      task,
      family,
      active,
      poolAdmissions: poolAdmissions.map(value => ({
        ...value,
        concurrency: holdsMeter(state, value.pool) ? 0 : admittedPoolConcurrency(value, poolCaps),
      })),
      familyLimit,
      totalLimit,
      ...(disk === undefined ? {} : { disk }),
      ...('why' in model ? { modelWhy: model.why } : {}),
      ...(effortWhy === null ? {} : { effortWhy }),
      ...(hostPlacement === undefined ? {} : { hostPlacement }),
      recordRefusal: recordRefusals,
      now: admittedAt,
      causedBy: state.recent.at(-1)?.id ?? null,
      priorEvents,
    }, log)
    if (result.kind === 'refused' || start === undefined) {
      refused.add(command.task)
      continue
    }
    if (result.host !== undefined) hostSelections.set(String(task.id), result.host)
    commands.push(start)
    active.push({ poolChain: poolChainFor(pool, state.pools), family })
  }
  return {
    decided: {
      ...withoutHostSelections(decision),
      commands,
      ...(hostSelections.size === 0 ? {} : { hostSelections }),
      events: decision.events.filter((event) => !('task' in event && refused.has(event.task))),
    },
    refused,
  }
}

/** Whether a gate holds the row for its runner: trust, a pane's allowlist or login, or an effort Codex does not take. */
const heldAtClaim = (state: RunState, task: Task): boolean => (state.heldRows ?? []).some((held) => held.task === task.id &&
  (held.why === HANDOFF_HOLD || held.why.startsWith(QUESTION_HOLD) || isCodexTrustHold(held.why) || isCodexEffortHold(held.why) || isFolderTrustHold(held.why) || isPaneAgentHold(held.why)))

/** A proposed decision may carry the hosts its own pass chose; a new pass answers for itself. */
function withoutHostSelections(decision: Decided & { readonly hostSelections?: ReadonlyMap<string, string> }): Decided {
  const own = { ...decision }
  delete own.hostSelections
  return own
}

function familyAdmission(
  model: string | undefined,
  laneName: string,
  config: Awaited<ReturnType<typeof readConfig>>,
): { readonly family: string | null; readonly familyLimit: number } {
  const lane = config.lanes.find((candidate) => candidate.name === laneName)
  const lanePool = lane?.pool ?? laneName
  const related = config.lanes.filter((candidate) => (candidate.pool ?? candidate.name) === lanePool)
  const names = [...new Set(related.flatMap((candidate) => Object.keys(candidate.familyCaps ?? {})))]
  const family = familyForModel(model, names)
  const limits = related.flatMap((candidate) => {
    const cap = candidate.familyCaps?.[family ?? '']
    return cap === undefined ? [] : [cap]
  })
  return {
    family,
    familyLimit: family === null ? (names.length === 0 ? Number.MAX_SAFE_INTEGER : 0) :
      limits.length === 0 ? Number.MAX_SAFE_INTEGER : Math.min(...limits),
  }
}

function admittedPoolConcurrency(
  value: { readonly pool: string; readonly concurrency: number },
  laneCaps: Readonly<Record<string, number>> | undefined,
): number {
  return poolAdmissionConcurrency(
    value.concurrency === Number.MAX_SAFE_INTEGER ? undefined : value.concurrency,
    laneCaps?.[value.pool],
    defaultPoolCaps[value.pool],
  )
}

/** The model each row was last routed to. */
const routedModels = eventFold<NonNullable<RunState['routing']>[number], Map<Task['id'], string>>(() => new Map(), (models, route) => {
  models.set(route.task, route.model)
})

export function activeCapacityFor(
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  config: Awaited<ReturnType<typeof readConfig>>,
): ActiveCapacity[] {
  return state.running.map((running) => {
    const agent = agentFor(running.task, state.taskAgents)
    const pool = running.pool ?? agent.pool ?? agent.kind ?? state.taskKind ?? 'claude'
    const model = running.model ?? routedModels(state.routing ?? []).get(running.task.id) ?? agent.model
    const lane = config.lanes.find((candidate) => candidate.name === state.lane)
    const lanePool = lane?.pool ?? lane?.name
    const relatedLanes = lanePool === undefined ? [] : config.lanes.filter((candidate) => (candidate.pool ?? candidate.name) === lanePool)
    const families = [...new Set(relatedLanes.flatMap((candidate) => Object.keys(candidate.familyCaps ?? {})))]
    return { poolChain: poolChainFor(pool, state.pools), family: familyForModel(model, families) }
  })
}

/** The last read of each sibling run's log, keyed by run id, with the file size and time it was read at. */
type SiblingReads = Map<string, {
  readonly size: number
  readonly mtimeMs: number
  readonly state: Awaited<ReturnType<FileEventLog['replay']>>
  readonly ended: boolean
}>

async function activeCapacityAcrossRuns(input: {
  readonly locks: MachineLocks
  readonly stateRootPath: string
  readonly instance: string
  readonly currentRun: ReturnType<typeof runId>
  readonly currentLog: FileEventLog
  readonly currentState: Awaited<ReturnType<FileEventLog['replay']>>
  readonly config: Awaited<ReturnType<typeof readConfig>>
  readonly seed: ReturnType<typeof seedFor>
  readonly paneLook: () => PaneLook
  readonly at: number
  readonly reportedMalformedLogs: Set<string>
  readonly siblingReads: SiblingReads
}): Promise<ActiveCapacity[]> {
  const active: ActiveCapacity[] = [], look = input.paneLook()
  /** Panes already counted: a row adopted into a pane another run's log still holds takes one seat, not two. */
  const seenPanes = new Set<string>()
  const states = new Map<string, { state: Awaited<ReturnType<FileEventLog['replay']>>; ended: boolean }>()
  const currentEvents = await input.currentLog.events()
  states.set(String(input.currentRun), { state: input.currentState, ended: standingIn(currentEvents).ended })
  await appendLiveCapacity(active, input.currentState, states.get(String(input.currentRun))!.ended, input.config, look, seenPanes)

  const sentinelsDir = join(input.stateRootPath, input.instance, 'sentinels')
  const runsDir = join(input.stateRootPath, input.instance, 'runs')
  const entries = await readdir(runsDir, { withFileTypes: true }).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === String(input.currentRun)) continue
    const run = runId(entry.name)
    const directory = join(runsDir, entry.name)
    if (!(await readdir(directory)).includes('log.jsonl')) continue
    // A sibling's log only grows, and most siblings ended long ago. Replaying every one in full on each
    // tick kept the loop busy all the time, so reuse the last read while the file is unchanged.
    const file = await stat(join(directory, 'log.jsonl'))
    const cached = input.siblingReads.get(entry.name)
    // A run no live daemon holds is over for seats whether or not its log says so: a crash writes no `run.ended`.
    const over = async (ended: boolean): Promise<boolean> => ended || !await runClaimIsLive(input.locks, input.instance, entry.name)
    if (cached !== undefined && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
      const done = await over(cached.ended)
      states.set(entry.name, { state: cached.state, ended: done })
      await appendLiveCapacity(active, cached.state, done, input.config, look, seenPanes, sentinelsDir)
      continue
    }
    const other = await FileEventLogAdapter.open(absPath(join(input.stateRootPath, input.instance)), run)
    try {
      const malformedLines = new Set<number>()
      const events = await other.events((line) => malformedLines.add(line))
      const unknownKinds = new Map<number, string>()
      const state = await other.replaySkippingMalformed(
        EMPTY_RUN_STATE(input.seed),
        (line) => malformedLines.add(line),
        (line, kind) => unknownKinds.set(line, kind),
      )
      for (const line of malformedLines) {
        const key = `${entry.name}:malformed:${line}`
        if (input.reportedMalformedLogs.has(key)) continue
        input.reportedMalformedLogs.add(key)
        await input.currentLog.append({
          at: instant(input.at), kind: 'daemon.fault_observed', operation: 'sibling log read',
          message: `Skipped malformed event in sibling run ${entry.name} at line ${line}`,
        })
      }
      for (const kind of new Set(unknownKinds.values())) {
        const key = `${entry.name}:unknown:${kind}`
        if (input.reportedMalformedLogs.has(key)) continue
        input.reportedMalformedLogs.add(key)
        await input.currentLog.append({
          at: instant(input.at), kind: 'daemon.fault_observed', operation: 'sibling log read',
          message: `Skipped unknown event kind ${kind} in sibling run ${entry.name}`,
        })
      }
      const ended = events.some((event) => event.kind === 'run.ended')
      const done = await over(ended)
      states.set(entry.name, { state, ended: done })
      input.siblingReads.set(entry.name, { size: file.size, mtimeMs: file.mtimeMs, state, ended })
      await appendLiveCapacity(active, state, done, input.config, look, seenPanes, sentinelsDir)
    } finally {
      await other.close()
    }
  }

  active.push(...await readStartReservations(input.stateRootPath, input.instance, states, input.at))
  return active
}

async function appendLiveCapacity(
  active: ActiveCapacity[],
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  ended: boolean,
  config: Awaited<ReturnType<typeof readConfig>>,
  look: PaneLook,
  seenPanes: Set<string>,
  siblingSentinelsDir?: string,
): Promise<void> {
  if (ended) return
  for (const running of state.running) {
    if (seenPanes.has(String(running.pane))) continue
    if (siblingSentinelsDir !== undefined && await siblingFinished(state, running, siblingSentinelsDir, legacyDoneDir(config.folder))) continue
    try { if ((await look(running.pane)).kind === 'closed') continue } catch { /* A failed read is not proof the pane ended. */ }
    seenPanes.add(String(running.pane))
    const one = { ...state, running: [running] }
    active.push(...activeCapacityFor(one, config))
  }
}

async function readStartReservations(
  stateRootPath: string,
  instance: string,
  runs: ReadonlyMap<string, { readonly state: Awaited<ReturnType<FileEventLog['replay']>>; readonly ended: boolean }>,
  now: number,
): Promise<ActiveCapacity[]> {
  const directory = join(stateRootPath, instance, 'start-reservations')
  const files = await readdir(directory).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const active: ActiveCapacity[] = []
  for (const name of files.filter((entry) => entry.endsWith('.json'))) {
    const path = join(directory, name)
    const raw = await readText(path)
    const reservation = raw === null ? null : parseStartReservation(raw)
    if (reservation === null) continue
    const owner = runs.get(reservation.run)
    const expired = reservation.expiresAt <= now || !processExists(reservation.pid)
    if (expired || owner === undefined || owner.ended || owner.state.started.some((task) => String(task) === reservation.task)) {
      await unlink(path).catch((error: unknown) => {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error
      })
      continue
    }
    active.push({ poolChain: reservation.poolChain, family: reservation.family })
  }
  return active
}

function parseStartReservation(raw: string): StartReservation | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return null
    const record = value as Partial<StartReservation>
    if (record.version !== 1 || typeof record.run !== 'string' || typeof record.task !== 'string' ||
        !Array.isArray(record.poolChain) || !record.poolChain.every((pool) => typeof pool === 'string') ||
        !(record.family === null || typeof record.family === 'string') ||
        !Number.isInteger(record.pid) || !Number.isFinite(record.expiresAt)) return null
    return record as StartReservation
  } catch {
    return null
  }
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM'
  }
}

function reservationPath(stateRootPath: string, instance: string, run: string, task: string): string {
  const key = createHash('sha256').update(`${run}\0${task}`).digest('hex')
  return join(stateRootPath, instance, 'start-reservations', `${key}.json`)
}

/** When the loop last decided. A run that is only waiting writes nothing, so a quiet log alone is no stall. */
type LastLook = { at?: Instant }

/** The last decision's time for this one to read. A proposed start decides nothing, so it counts as no look. */
function lastLook(input: { readonly looked?: LastLook; readonly proposed?: Decided; readonly clock: () => number }): { readonly lookedAt?: Instant } {
  if (input.looked === undefined || input.proposed !== undefined) return {}
  const { at } = input.looked
  input.looked.at = instant(input.clock())
  return at === undefined ? {} : { lookedAt: at }
}

/**
 * A Codex row in a directory Codex does not trust, or at an effort its model does not list, waits
 * before it takes a lock or a pane. Trust first: a row that is now trusted has its effort read in the same pass.
 */
async function gateCodexRows(
  input: Pick<Parameters<typeof decideWithInstanceCapacity>[0], 'log' | 'config' | 'home' | 'clock' | 'readCodexModels' | 'seed'>,
  initial: RunState,
): Promise<RunState> {
  const { log, config, clock } = input
  let state = initial
  if (await gateCodexTrust({ state, log, folder: config.folder,
    configFile: join(harnessRoot(config, 'codex', input.home, config.chat.harness === 'codex' ? config.chat.integration : undefined), 'config.toml'),
    now: instant(clock()) })) {
    state = await log.replay(EMPTY_RUN_STATE(input.seed))
  }
  if (await gateCodexEffort({ state, log, folder: config.folder, now: instant(clock()), readModels: input.readCodexModels })) {
    state = await log.replay(EMPTY_RUN_STATE(input.seed))
  }
  return state
}

/**
 * A stopped run with no live work can end without asking capacity or admission.
 * In particular, a sibling log or a pool reader must not keep a stop alive.
 */
async function endIdleStop(input: {
  readonly stateRootPath: string
  readonly name: string
  readonly seed: ReturnType<typeof seedFor>
  readonly log: FileEventLog
  readonly clock: () => number
}, state: RunState): Promise<{ readonly decision: Decided; readonly state: RunState }> {
  const at = instant(input.clock())
  const decision = decide(state, at)
  await recordPhaseTransition(input.log, state, decision, at, resolve(input.stateRootPath, input.name, 'control'))
  return { decision, state: await input.log.replay(EMPTY_RUN_STATE(input.seed)) }
}

/** The pool a lane ends with, and its parents, read as admission would read them for a row on that pool. */
function endingPoolReadings(
  pool: string,
  state: RunState,
  input: { readonly clock: () => number; readonly readPoolBudget: BootDependencies['readPoolBudget'] },
): Promise<readonly PoolAdmission[]> {
  const kind = readerKindForPool(pool, state.taskAgents, TASK_AGENT_KINDS, state.pools)
  return poolAdmissionsFor({ pool, ...(kind === undefined ? {} : { kind }), state, at: instant(input.clock()), readPoolBudget: input.readPoolBudget })
}

/**
 * Hold the rows something else has: a handoff, or another pane's model server. Runs before the other gates.
 * It also reads the pool the lane ends with, which every later gate and the decision see.
 */
async function gateTakenRows(initial: RunState, input: {
  readonly stateRootPath: string
  readonly name: string
  readonly seed: ReturnType<typeof seedFor>
  readonly log: FileEventLog
  readonly clock: () => number
  readonly readPoolBudget: BootDependencies['readPoolBudget']
  readonly hasAgent?: (name: string) => Promise<boolean>
}): Promise<RunState> {
  let state = initial
  if (state.phase === 'reporting' || state.phase === 'idle') return state
  // A row a handoff has is held first, so every gate after this one leaves it alone.
  if (await gateHandoffRows({
    state, log: input.log, handoffs: resolve(input.stateRootPath, input.name, 'work', 'handoffs'),
    now: instant(input.clock()), hasAgent: input.hasAgent ?? (async () => true),
  })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  // The pool that ends the lane is read before anything is decided against its line.
  if (await readLaneEnd({ state, log: input.log, now: instant(input.clock()), read: (pool) => endingPoolReadings(pool, state, input) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  // A `pi` row waits while another pane has its model server. Before the other gates, so one lifted here is read by them.
  if (await gateModelServerRows({ state, log: input.log, now: instant(input.clock()) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  return state
}

// Project these holds for this decision only, including the last check before dispatch.
// An answer removes no other hold, and every linked question must be answered.
async function withQuestionHolds(state: RunState, root: string): Promise<RunState> {
  if (!state.queue.length) return state
  const open = await listRowQuestions(root)
  const holds = open.flatMap(({ id, row }) => {
    const task = state.queue.find(task => task.id === row)
    if (!task || state.started.includes(task.id)) return []
    return [{ task: task.id, cwd: String(task.cwd ?? ''), file: join(root, 'questions', `${id}.json`), why: QUESTION_HOLD + id }]
  })
  return holds.length ? { ...state, heldRows: [...(state.heldRows ?? []), ...holds] } : state
}

async function decideWithInstanceCapacity(input: {
  readonly locks: MachineLocks
  readonly stateRootPath: string
  readonly name: string
  readonly run: ReturnType<typeof runId>
  readonly laneName: string
  readonly config: Awaited<ReturnType<typeof readConfig>>
  readonly home: string
  readonly seed: ReturnType<typeof seedFor>
  readonly log: FileEventLog
  readonly clock: () => number
  readonly readPoolBudget: BootDependencies['readPoolBudget']
  readonly readCodexModels: CodexModelsReader
  readonly measureDisk: FreeDiskReader
  readonly hostPlacementForTask?: BootDependencies['hostPlacementForTask']
  readonly pullRequests?: PullRequestLister
  readonly paneLook: () => PaneLook
  readonly totalLimit: number
  readonly reportedMalformedLogs: Set<string>
  readonly siblingReads: SiblingReads
  readonly proposed?: Decided
  readonly poolCaps?: Readonly<Record<string, number>>
  readonly recordRefusals?: boolean
  /** Whether Herdr still has an agent of this name; only a pass that records refusals asks. */
  readonly hasAgent?: (name: string) => Promise<boolean>
  readonly looked?: LastLook
}): Promise<{ readonly decision: Decided; readonly state: Awaited<ReturnType<FileEventLog['replay']>> }> {
  let state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  if (state.stopped !== null && state.running.length === 0) return endIdleStop(input, state)
  // A row held after three refused starts is proposed again once its ten minutes pass; dispatch then retries or abandons it.
  if (state.phase !== 'reporting' && state.phase !== 'idle' &&
    (state.heldRows ?? []).some((held) => held.why.startsWith(REFUSED_START_HOLD)) && await liftRefusedStartHolds({
    state, startFailures: foldStartFailures(await input.log.events()), now: instant(input.clock()), append: (event) => input.log.append(event),
  })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  const heldBefore = new Set((state.heldRows ?? []).map((row) => String(row.task))) // the disk gate may lift one of these before the path gate looks
  if (input.recordRefusals ?? true) state = await gateTakenRows(state, input)
  // A fresh decision holds or releases large-output rows first; a dispatch re-check only admits.
  // Once the run is reporting or over, the gate has nothing left to decide.
  if (input.proposed === undefined && (input.recordRefusals ?? true) && state.phase !== 'reporting' && state.phase !== 'idle' &&
    await gateLargeOutputRows({ state, log: input.log, measure: input.measureDisk, folder: input.config.folder, now: instant(input.clock()) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  // A row of any harness whose folder does not exist waits until it does. It runs before the trust gates, so none blames the config for a folder that is not there.
  if ((input.recordRefusals ?? true) && state.phase !== 'reporting' && state.phase !== 'idle' &&
    await gateMissingFolder({ state, log: input.log, folder: input.config.folder, now: instant(input.clock()) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  // Held for `proposed` starts too: the weekly route admits rows without a fresh `decide`.
  if ((input.recordRefusals ?? true) && state.phase !== 'reporting' && state.phase !== 'idle') state = await gateCodexRows(input, state)
  // A Cursor, Copilot, OpenCode or Pi row waits outside the instance folder and `trustedFolders`: their trust is unrecorded.
  if ((input.recordRefusals ?? true) && state.phase !== 'reporting' && state.phase !== 'idle' &&
    await gateFolderTrust({ state, log: input.log, folder: input.config.folder, trustedFolders: input.config.trustedFolders ?? [], now: instant(input.clock()) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  // A Claude row whose pool names a mode or allowlist waits until the allowlist and the login it will load are there.
  if ((input.recordRefusals ?? true) && state.phase !== 'reporting' && state.phase !== 'idle' &&
    await gatePaneAgents({ state, log: input.log, folder: input.config.folder, home: input.home, now: instant(input.clock()) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  // Rows that write a path an earlier row or an open pull request also writes wait until that work lands.
  // The weekly route starts rows through `admit` with a proposed decision, so the gate runs for those too.
  if ((input.recordRefusals ?? true) && input.pullRequests !== undefined &&
    state.phase !== 'reporting' && state.phase !== 'idle' &&
    await gatePathConflicts({ state, log: input.log, list: input.pullRequests, folder: input.config.folder, heldBefore, now: instant(input.clock()) })) {
    state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
  }
  const active = await activeCapacityAcrossRuns(
    {
      locks: input.locks, stateRootPath: input.stateRootPath, instance: input.name, currentRun: input.run, currentLog: input.log,
      currentState: state, config: input.config, seed: input.seed, paneLook: input.paneLook, at: input.clock(),
      reportedMalformedLogs: input.reportedMalformedLogs, siblingReads: input.siblingReads,
    },
  )
  if (input.proposed === undefined) state = withAdmissionCaps(state, input.poolCaps)
  const decision = await decisionWithAdmission(
    { ...await withQuestionHolds(state, join(input.stateRootPath, input.name)), ...lastLook(input) }, instant(input.clock()), input.config, input.laneName, input.readPoolBudget,
    input.log, input.proposed, input.poolCaps, active, input.totalLimit, input.recordRefusals ?? true,
    input.measureDisk,
    input.hostPlacementForTask,
    input.clock,
    input.readCodexModels,
  )
  await recordPhaseTransition(input.log, state, decision, instant(input.clock()), resolve(input.stateRootPath, input.name, 'control'))
  return { decision, state: await input.log.replay(EMPTY_RUN_STATE(input.seed)) }
}

async function observeSessionTasks(
  log: FileEventLog,
  seed: RunState,
  taskRuntime: DaemonTaskRuntime,
): Promise<RunState> {
  return observeRunningTasks(await log.replay(seed), taskRuntime)
}

function hostPlacementOptions(hosts: HostSteps | undefined, hostPlacementForTask: BootDependencies['hostPlacementForTask']) {
  if (hosts !== undefined) return { hosts }
  return hostPlacementForTask === undefined ? {} : { hostPlacementForTask }
}

function beforeStartFor(
  config: Awaited<ReturnType<typeof readConfig>>,
  hosted: HostedReader,
  store: ReturnType<typeof fileMergeCycleStore>,
  onHostSelected?: BootDependencies['onHostSelected'],
  mayStart?: BootDependencies['mayStart'],
): BeforeStart {
  return async (task, host) => {
    await recordBaselineBeforeStart(task, config, hosted, store)
    if (host !== undefined) await onHostSelected?.(task, host)
    return await mayStart?.() ?? true
  }
}

async function dispatchWithInstanceCapacity(input: {
  readonly locks: MachineLocks
  readonly stateRootPath: string
  readonly name: string
  readonly run: ReturnType<typeof runId>
  readonly laneName: string
  readonly config: Awaited<ReturnType<typeof readConfig>>
  readonly home: string
  readonly seed: ReturnType<typeof seedFor>
  readonly log: FileEventLog
  readonly clock: () => number
  readonly readPoolBudget: BootDependencies['readPoolBudget']
  readonly readCodexModels: CodexModelsReader
  readonly measureDisk: FreeDiskReader
  readonly paneLook: () => PaneLook
  readonly totalLimit: number
  readonly reportedMalformedLogs: Set<string>
  readonly siblingReads: SiblingReads
  readonly poolCaps?: Readonly<Record<string, number>>
  readonly decision: Decided
  readonly taskRuntime: DaemonTaskRuntime
  readonly publish: (recap: string) => Promise<RunState>
  readonly beforeStart: BeforeStart
  readonly hostPlacementForTask?: BootDependencies['hostPlacementForTask']
}): Promise<{ readonly state: RunState; readonly outcome: 'dispatched' | 'deferred' }> {
  const requestedStarts = input.decision.commands.filter((command) => command.kind === 'start-task')
  if (requestedStarts.length === 0) {
    let state = await dispatchStartTasks(input.decision, input.taskRuntime)
    for (const command of input.decision.commands) {
      if (command.kind === 'publish') {
        state = await input.publish(command.recap)
      }
    }
    return { state, outcome: 'dispatched' }
  }
  const admission = await reserveAdmittedStarts(input, requestedStarts.length)
  if (admission === null) return { state: await input.log.replay(EMPTY_RUN_STATE(input.seed)), outcome: 'deferred' }
  try {
    const hostSelections = (admission.decision as Decided & { readonly hostSelections?: ReadonlyMap<string, string> }).hostSelections
    let current = await dispatchStartTasks(admission.decision, input.taskRuntime, async (task, host) => {
      await refreshStartReservation(input.stateRootPath, input.name, input.run, String(task.id), input.clock)
      return input.beforeStart(task, host)
    }, hostSelections)
    for (const command of admission.decision.commands) {
      if (command.kind === 'publish') {
        current = await input.publish(command.recap)
      }
    }
    return { state: current, outcome: admission.deferred ? 'deferred' : 'dispatched' }
  } finally {
    const state = await input.log.replay(EMPTY_RUN_STATE(input.seed))
    const failed = admission.reservations.filter((reservation) => !state.started.some((task) => String(task) === reservation.task))
    await removeReservations(failed.map((reservation) => reservation.path))
  }
}

async function reserveAdmittedStarts(
  input: Parameters<typeof dispatchWithInstanceCapacity>[0],
  requestedCount: number,
): Promise<{ readonly decision: Decided; readonly deferred: boolean; readonly reservations: readonly StartReservationFile[] } | null> {
  const acquired = await input.locks.acquire(
    { kind: 'resource', resource: `daemon-admission-${input.name}` }, { wait: 0 },
  )
  if (acquired.kind !== 'held') return null
  let decision: Decided
  let reservations: readonly StartReservationFile[] = []
  let deferred = false
  try {
    const result = await decideWithInstanceCapacity({
      locks: input.locks, stateRootPath: input.stateRootPath, name: input.name, run: input.run, laneName: input.laneName,
      config: input.config, seed: input.seed, log: input.log, clock: input.clock,
      home: input.home,
      readPoolBudget: input.readPoolBudget, readCodexModels: input.readCodexModels, measureDisk: input.measureDisk, paneLook: input.paneLook, totalLimit: input.totalLimit,
      ...(input.hostPlacementForTask === undefined ? {} : { hostPlacementForTask: input.hostPlacementForTask }),
      proposed: input.decision, recordRefusals: false,
      reportedMalformedLogs: input.reportedMalformedLogs, siblingReads: input.siblingReads,
      ...(input.poolCaps === undefined ? {} : { poolCaps: input.poolCaps }),
    })
    decision = result.decision
    const allowedStarts = decision.commands.filter((command) => command.kind === 'start-task')
    deferred = allowedStarts.length < requestedCount
    if (allowedStarts.length > 0) {
      const created = await createStartReservations(input, result.state, allowedStarts)
      if (created === null) {
        deferred = true
        decision = withoutStarts(decision)
      } else if (created.length > 0) reservations = created
    }
  } finally {
    await acquired.lock.release()
  }
  return { decision, deferred, reservations }
}

function withoutStarts(decision: Decided): Decided {
  return { ...decision, commands: decision.commands.filter((command) => command.kind !== 'start-task') }
}

async function createStartReservations(
  input: Parameters<typeof dispatchWithInstanceCapacity>[0],
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  starts: readonly Decided['commands'][number][],
): Promise<readonly StartReservationFile[] | null> {
  const rows = reservationRows(state, starts, input)
  if (rows.length !== starts.length) return null
  await mkdir(join(input.stateRootPath, input.name, 'start-reservations'), { recursive: true })
  const created: StartReservationFile[] = []
  try {
    for (const reservation of rows) {
      const path = reservationPath(input.stateRootPath, input.name, reservation.run, reservation.task)
      if (!(await createFile(path, `${JSON.stringify(reservation)}\n`))) {
        await removeReservations(created.map((file) => file.path))
        return null
      }
      created.push({ task: reservation.task, path })
    }
  } catch (error) {
    await removeReservations(created.map((file) => file.path))
    throw error
  }
  return created
}

function reservationRows(
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  commands: readonly Decided['commands'][number][],
  input: {
    readonly run: ReturnType<typeof runId>
    readonly clock: () => number
    readonly config: Awaited<ReturnType<typeof readConfig>>
    readonly laneName: string
  },
): StartReservation[] {
  const lane = input.config.lanes.find((candidate) => candidate.name === input.laneName)
  const lanePool = lane?.pool ?? input.laneName
  const relatedLanes = input.config.lanes.filter((candidate) => (candidate.pool ?? candidate.name) === lanePool)
  const families = [...new Set(relatedLanes.flatMap((candidate) => Object.keys(candidate.familyCaps ?? {})))]
  return commands.flatMap((command) => {
    if (command.kind !== 'start-task') return []
    const task = state.queue.find((candidate) => candidate.id === command.task)
    if (task === undefined) return []
    const selected = chosenAgentAt(task, state, command.chainIndex ?? command.routing?.chainIndex ?? 0)
    const pool = command.pool ?? selected.pool ?? selected.kind ?? state.taskKind ?? 'claude'
    const model = command.model ?? command.routing?.model ?? selected.model
    return [{
      version: 1,
      run: String(input.run),
      task: String(task.id),
      poolChain: poolChainFor(pool, state.pools),
      family: familyForModel(model, families),
      pid: process.pid,
      expiresAt: input.clock() + START_RESERVATION_TTL_MS,
    }]
  })
}

async function refreshStartReservation(
  stateRootPath: string,
  instance: string,
  run: ReturnType<typeof runId>,
  task: string,
  clock: () => number,
): Promise<void> {
  const path = reservationPath(stateRootPath, instance, String(run), task)
  const raw = await readText(path)
  const reservation = raw === null ? null : parseStartReservation(raw)
  if (reservation === null) throw new Error(`Start reservation disappeared before launching task ${task}`)
  await replaceFile(path, `${JSON.stringify({ ...reservation, expiresAt: clock() + START_RESERVATION_TTL_MS })}\n`)
}

async function removeReservations(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    await unlink(path).catch((error: unknown) => {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error
    })
  }
}

function poolChainFor(pool: string, pools: RunState['pools']): string[] {
  const chain: string[] = []
  const seen = new Set<string>()
  let current: string | undefined = pool
  while (current !== undefined && !seen.has(current)) {
    chain.push(current)
    seen.add(current)
    current = pools?.[current]?.parent
  }
  return chain
}

function familyForModel(model: string | null | undefined, families: readonly string[]): string | null {
  if (model == null) return null
  const normalized = model.toLowerCase()
  const tokens = new Set(normalized.split(/[^a-z0-9]+/).filter(Boolean))
  return [...families].sort((left, right) => right.length - left.length)
    .find((family) => normalized === family.toLowerCase() || tokens.has(family.toLowerCase())) ?? null
}

const shareTermsOf = (state: RunState, at: Instant): ReaderShareTerms => ({
  anchor: state.startedAt ?? at,
  plan: state.weekPlan,
  ceiling: state.ceiling,
  override: state.weekOverride,
  overridePct: state.weekOverridePct,
})

async function poolAdmissionsFor(input: {
  readonly pool: string
  readonly kind?: TaskAgentKind
  readonly state: Awaited<ReturnType<FileEventLog['replay']>>
  readonly at: Instant
  readonly readPoolBudget: BootDependencies['readPoolBudget']
}): Promise<PoolAdmission[]> {
  const chain = poolChainFor(input.pool, input.state.pools)
  const terms = shareTermsOf(input.state, input.at)
  return Promise.all(chain.map(async (pool) => {
    const definition = input.state.pools?.[pool]
    const budget = definition?.budget
    let reading: AdmissionReading = budget?.shape === 'window' || budget?.shape === 'metered'
      ? { kind: 'unavailable' }
      : { kind: 'not-required' }
    if (budget?.shape === 'window' && budget.reader === undefined && input.kind === 'claude') {
      reading = claudeAdmissionReading(input.state, input.at, budget.ceilingPct)
    } else if (budget !== undefined && input.readPoolBudget !== undefined) {
      try {
        reading = await input.readPoolBudget(pool, input.at, budget, terms, input.kind, readAfresh(pool, input.state, input.at))
      } catch {
        reading = { kind: 'unavailable' }
      }
    }
    const limitedUntil = poolLimitedUntil(pool, input.state, input.at)
    return {
      pool,
      concurrency: definition?.concurrency ?? Number.MAX_SAFE_INTEGER,
      reading,
      ceilingPct: budget?.shape === 'window' ? budget.ceilingPct : 100,
      ...(limitedUntil === null ? {} : { limitedUntil }),
    }
  }))
}

function claudeAdmissionReading(
  state: Awaited<ReturnType<FileEventLog['replay']>>,
  at: Instant,
  ceilingPct: number,
): AdmissionReading {
  const current = state.readings.filter((reading) =>
    reading.kind === 'reading' && isCurrent(reading, at, state.zone),
  )
  const working = current.filter((reading) => reading.kind === 'reading' && reading.paneState === 'working')
  const candidates = working.length > 0 ? working : current
  let chosen = candidates[0]
  for (const reading of candidates.slice(1)) {
    if (reading.kind === 'reading' && chosen?.kind === 'reading' && reading.percent > chosen.percent) chosen = reading
  }
  if (chosen?.kind !== 'reading') return { kind: 'unavailable' }

  const high = state.windowHigh !== null && state.windowHigh !== undefined && at < state.windowHigh.until
    ? state.windowHigh.percent
    : null
  const fiveHour = high !== null && high > chosen.percent ? high : chosen.percent
  const percent = claudePoolPercent(fiveHour, state, at, ceilingPct)
  if (percent === null) return { kind: 'unavailable' }
  return { kind: 'reading', percent: Number(percent), readAt: chosen.readAt }
}
