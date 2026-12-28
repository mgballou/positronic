/**
 * §5.2 — completion has one constructor and one source.
 *
 * The sentinel on disk is the sole evidence a task finished. Run state may say
 * a task was started, budgeted, nudged or abandoned; it may never say
 * *finished*. A task with a sentinel is `finished` regardless of what run state
 * records — that asymmetry is the fix, because a supervisor that dies stops
 * writing run state while agents keep writing sentinels.
 *
 * A sentinel is necessary, not always sufficient: when the brief requires
 * checks (ADR 0010), a sentinel without a passing self-check, or without the
 * full flow the brief names, resolves `unchecked` rather than `finished`.
 */

import { activeTimeSince, groundPauses, isGrounded, pausedTime, rowDeadlineOf } from './max-life.js'
import type { GroundClock, Pause } from './max-life.js'
import { exhaustedRowPrompt, rowPromptDue, rowPromptInspectionOver } from './row-prompt-retry.js'
import type { RowPromptRetry } from './row-prompt-retry.js'
import type { Duration, Instant, TaskId } from './primitives.js'
import { addTo, instant } from './primitives.js'
import type { Observation, StageDecision, SupervisionLevel } from './supervision.js'
import { stageOf, stallOf } from './supervision.js'

/**
 * The four signals that close a task with no sentinel. None of them is the
 * agent's own report of itself, and every one is a thing a *finished* agent
 * cannot produce.
 */
export type Signal =
  | { readonly kind: 'went-working'; readonly at: Instant }
  | { readonly kind: 'pane-painted'; readonly at: Instant }
  | { readonly kind: 'cost-climbed'; readonly at: Instant }
  | { readonly kind: 'file-changed'; readonly at: Instant }

/**
 * Why there is no verdict yet. `held` is a held *answer*, not a held task: the
 * run may not resolve while one stands, and the reason says what it is waiting
 * on. Each member is here because the spec names the condition somewhere.
 */
export const HELD_REASONS = [
  'still-working', // §5.2 — a signal moved inside `idleSpan`
  'window-full', // §6, §7 row 21
  'usage-limit', // §7 row 11
  'precondition-unmet', // §6.5
  'lock-held', // Appendix A checkpoint 1
  'no-room', // §5.9
  'fault-backoff', // §6.1 — `Recovery.every`, the interval between two retries
] as const
export type HeldReason = (typeof HELD_REASONS)[number]

/**
 * Why a task that started will never finish. §5.2 names the first four.
 *
 * `already-finished` is the reason the 2026-08-26 midnight run needed and did
 * not have. Five ids were started a second time after their sentinel had
 * already been seen; a sentinel is one file per task id and the daemon had read
 * it, so the second pane could never resolve. Every one of the four signals
 * kept arriving from it — `pane-painted` most of all — so
 * `no-signal-past-backstop` was never true and `Settling` waited an hour on
 * tasks that were finished. None of the five reasons meant *this already
 * finished*, so a person answering the escalation could not close one honestly
 * either.
 */
export const LEGACY_ABANDON_REASONS = [
  'no-signal-past-backstop',
  'pane-closed',
  'agent-crashed',
  'prompt-never-landed',
  'budget-exceeded', // §6.1, §7 row 22
  'already-finished', // the sentinel is already in, so this pane cannot write one
  'quiet-after-nudge', // quiet for `idleSpan`, nudged, and quiet for `idleSpan` again
  'start-failed', // three durable start attempts failed; the queue row is released
] as const
export const ABANDON_REASONS = [...LEGACY_ABANDON_REASONS, 'deadline'] as const
export type AbandonReason = (typeof ABANDON_REASONS)[number]

/**
 * `seenAt` is when the **daemon** observed the sentinel, never the `at` field
 * inside the file. Measured on the four sentinels of 23 August: two were
 * stamped `-05:00` on a machine running `-04:00`, and two carried clock faces
 * roughly three hours after the dispatcher had already read them off disk. Only
 * one of the four was trustworthy.
 *
 * The file's contents are the outcome prose and the suggested next step; its
 * timestamp is the agent's self-report, and self-reports are what this design
 * stops trusting.
 */
export type SentinelRecord = {
  readonly task: TaskId
  readonly seenAt: Instant
  readonly outcome?: string
  readonly next?: string | null
  /** Declared artifacts travel with the observed sentinel through replay. */
  readonly produced?: readonly ProducedArtifact[]
  /** A code task's unmerged pull request, when its sentinel names one. */
  readonly pr?: string
  /** The checks the agent recorded against its brief. Absent on old observations. */
  readonly checks?: readonly CheckEvidence[]
  /** `blocked` when the task ended on an adopted `blocked` record; absent is done. */
  readonly status?: 'blocked'
  /**
   * Why this file is not a report. Set means the workspace found a file where
   * a sentinel should be and could not read a finish out of it — it would not
   * parse, it is not an object, its `task` field names some other task, or it
   * carries no outcome. **A record with this set never closes a task.**
   *
   * It is carried on the record rather than dropped at the workspace because
   * the run has to be told: a task whose sentinel is unreadable is one that
   * needs looking at, and a silently discarded file is a task that hangs to
   * its backstop with nobody ever saying why.
   */
  readonly unreadable?: string
}

export type SentinelIndex = readonly SentinelRecord[]

/** The event-safe shape of a produced record; records owns validation. */
export type ProducedArtifact = {
  readonly kind: 'review' | 'report' | 'finding' | 'film' | 'screenshot'
  readonly title: string
  readonly path: string
  readonly lead?: string
  readonly url?: string
}

/** The event-safe shape of a recorded check; records owns validation. */
export type CheckEvidence = {
  readonly kind: 'self-check' | 'full-flow'
  readonly name: string
  readonly result: 'passed' | 'failed'
}

/**
 * **A task whose brief asks for checks.** It needs a passing self-check, and
 * when `fullFlow` is set, a passing `full-flow` check of that name.
 */
export type CheckRequirement = { readonly task: TaskId; readonly fullFlow: string | null }

export type CheckProblem =
  | { readonly kind: 'missing-self-check' }
  | { readonly kind: 'missing-full-flow'; readonly name: string }
  | { readonly kind: 'failed-check'; readonly name: string }

export type Completion =
  | StageDecision
  | {
      readonly kind: 'finished'
      readonly at: Instant
      readonly outcome: string
      readonly next: string | null
    }
  /**
   * A sentinel is in, but the checks its brief required are missing or failed.
   * The work is not done: the run reports it and does not count it finished.
   */
  | {
      readonly kind: 'unchecked'
      readonly at: Instant
      readonly outcome: string
      readonly next: string | null
      readonly problems: readonly CheckProblem[]
    }
  | { readonly kind: 'held'; readonly reason: HeldReason }
  | {
      readonly kind: 'abandoned'
      readonly at: Instant
      readonly why: AbandonReason
      readonly lastSignal: Signal
    }
  | { readonly kind: 'never-started' }

/**
 * The narrow shape `completionOf` needs. Declared here rather than taking the
 * whole run state, so the one decision this function makes is visible from its
 * signature.
 */
export type RunEvidence = GroundClock & {
  readonly rowPromptRetries?: readonly RowPromptRetry[]
  readonly idleSpan: Duration
  readonly queue: readonly { readonly id: TaskId; readonly minutes: Duration }[]
  readonly started: readonly TaskId[]
  readonly running: readonly {
    readonly task: { readonly id: TaskId }
    readonly since: Instant
    readonly pool?: string
  }[]
  readonly signals: readonly { readonly task: TaskId; readonly signals: readonly Signal[] }[]
  /**
   * Every usage-limit hold, as `RunState.limited` folds it. Optional, as it is
   * there: absent reads as nothing held, which is how this read before holds
   * reached it.
   */
  readonly limited?: readonly LimitHold[]
  /** The lane's deadline, past which no hold keeps a task. Absent or `null` is none. */
  readonly deadline?: Instant | null
  /** The cutoff running rows keep after `run until` moved `deadline`. */
  readonly rowDeadline?: Instant | null
  /**
   * The tasks whose briefs require checks, carried from task startup. A task
   * not listed finishes on its sentinel alone, as it did before checks.
   */
  readonly checksRequired?: readonly CheckRequirement[]
  /** Busy-row evidence and its current staged response, when available. */
  readonly supervision?: {
    readonly observations: readonly Observation[]
    readonly level: SupervisionLevel
    readonly stage: 0 | 1 | 2 | 3 | 4
    readonly stepUpsUsed?: number
    readonly stepUpChain?: readonly string[]
  }
}

/**
 * **One usage-limit hold on a task.** `since` is when the hold was written;
 * absent on a state built before it, and such a hold gives back no minutes.
 */
export type LimitHold = {
  readonly task: TaskId
  readonly until: Instant
  readonly owed: boolean
  readonly since?: Instant
  readonly pool?: string
  readonly guessed?: true
  readonly continuedAt?: Instant
}

/**
 * **The holds that bear on a row where it runs now.** A row stopped by a Codex
 * limit may fall to the Claude link of its chain, and its Codex hold still
 * stands. That hold says nothing about the Claude pane: matched by task alone it
 * kept the pane from its nudge, and took the pane's exit for a limit. A hold or a
 * row whose pool was never recorded matches by task.
 */
export const holdsOnPool = (
  limited: readonly LimitHold[] | undefined,
  task: TaskId,
  pool: string | undefined,
): readonly LimitHold[] =>
  (limited ?? []).filter(
    (hold) =>
      hold.task === task && (hold.pool === undefined || pool === undefined || hold.pool === pool),
  )

const holdsFor = (run: RunEvidence, task: TaskId): readonly LimitHold[] =>
  holdsOnPool(run.limited, task, run.running.find((r) => r.task.id === task)?.pool)

/**
 * The latest signal of a list, read once for each list. A working row gains a signal every time its
 * screen changes, hundreds in a night, and every look at the row asks for the latest several times.
 */
export const latestSignal = (signals: readonly Signal[]): Signal | null => {
  const known = LATEST.get(signals)
  if (known !== undefined) return known
  let best: Signal | null = null
  for (const s of signals) {
    if (best === null || s.at > best.at) best = s
  }
  LATEST.set(signals, best)
  return best
}

const LATEST = new WeakMap<readonly Signal[], Signal | null>()

/** What a task's recorded checks lack against its brief's requirement. */
export function checkProblemsOf(
  requirement: CheckRequirement,
  checks: readonly CheckEvidence[],
): readonly CheckProblem[] {
  const problems: CheckProblem[] = []
  if (!checks.some((c) => c.kind === 'self-check')) problems.push({ kind: 'missing-self-check' })
  const flow = requirement.fullFlow
  if (flow !== null && !checks.some((c) => c.kind === 'full-flow' && c.name === flow)) {
    problems.push({ kind: 'missing-full-flow', name: flow })
  }
  for (const c of checks) {
    if (c.result === 'failed') problems.push({ kind: 'failed-check', name: c.name })
  }
  return problems
}

const closedBy = (sentinel: SentinelRecord, run: RunEvidence): Completion => {
  const outcome = sentinel.outcome ?? ''
  const next = sentinel.next ?? null
  const requirement = run.checksRequired?.find((r) => r.task === sentinel.task)
  const problems =
    requirement === undefined ? [] : checkProblemsOf(requirement, sentinel.checks ?? [])
  return problems.length === 0
    ? { kind: 'finished', at: sentinel.seenAt, outcome, next }
    : { kind: 'unchecked', at: sentinel.seenAt, outcome, next, problems }
}

const signalsFor = (run: RunEvidence, task: TaskId): readonly Signal[] =>
  run.signals.find((s) => s.task === task)?.signals ?? []

const startedAt = (run: RunEvidence, task: TaskId): Instant | null => {
  const running = run.running.find((r) => r.task.id === task)
  if (running !== undefined) return running.since

  const first = signalsFor(run, task).reduce<Signal | null>(
    (acc, s) => (acc === null || s.at < acc.at ? s : acc),
    null,
  )
  return first === null ? null : first.at
}

export function completionOf(
  task: TaskId,
  sentinels: SentinelIndex,
  run: RunEvidence,
  now: Instant,
): Completion {
  /**
   * **A file the core could not read is not evidence of anything.** §5.2 makes
   * the sentinel the sole evidence a task finished, and the corollary nobody
   * wrote down is that the evidence has to be readable. An unreadable one is
   * skipped here and raised as `sentinel-unreadable` by the supervisor, so the
   * task falls through to the ordinary held-or-abandoned reading — which is the
   * truth about it — instead of resolving as a finish with an empty outcome.
   */
  const sentinel = sentinels.find((s) => s.task === task && s.unreadable === undefined)
  if (sentinel !== undefined) return closedBy(sentinel, run)

  if (!run.started.includes(task)) return { kind: 'never-started' }

  const start = startedAt(run, task)
  if (start === null || isGrounded(run) || run.rowPromptRetries?.some((retry) => retry.task === task)) {
    return { kind: 'held', reason: 'still-working' }
  }

  // A usage limit pauses an untimed row's backstop. Timed lanes instead
  // share the run's wrap-up period, including rows still held at the deadline.
  const holds = holdsFor(run, task)
  const deadline = rowDeadlineOf(run)
  const beforeDeadline = deadline === null || now < deadline
  if (beforeDeadline && holds.some((l) => now < l.until || l.owed)) {
    return { kind: 'held', reason: 'usage-limit' }
  }

  const supervised = supervisionOf(run.supervision)
  if (supervised !== null) return supervised

  // A timed lane has one shared cutoff. Row estimates only plan admission.
  if (deadline !== null) return { kind: 'held', reason: 'still-working' }

  const last = latestSignal(signalsFor(run, task)) ?? { kind: 'went-working' as const, at: start }
  const minutes = run.queue.find((t) => t.id === task)?.minutes
  const backstop =
    minutes === undefined ? null : backstopOf(start, minutes, holds, run, now)

  const stillMoving = activeTimeSince(last.at, run, now) < run.idleSpan
  const beforeBackstop = backstop === null || now < backstop
  if (stillMoving || beforeBackstop) return { kind: 'held', reason: 'still-working' }

  return { kind: 'abandoned', at: now, why: 'no-signal-past-backstop', lastSignal: last }
}

/** Busy rows use progress and stall stages; silence remains quietOf's domain. */
function supervisionOf(input: RunEvidence['supervision']): StageDecision | null {
  if (input === undefined) return null
  const stalls = stallOf(input.observations, input.level)
  if (stalls.length === 0) return { kind: 'moving' }
  return stageOf({
    level: input.level,
    stage: input.stage,
    stuck: true,
    ...(input.stepUpsUsed === undefined ? {} : { stepUpsUsed: input.stepUpsUsed }),
    ...(input.stepUpChain === undefined ? {} : { stepUpChain: input.stepUpChain }),
  })
}

/** A minute covered by both a usage hold and a person's hold is credited once. */
function backstopOf(
  start: Instant,
  minutes: Duration,
  holds: readonly LimitHold[],
  run: GroundClock,
  now: Instant,
): Instant {
  const pauses = holds.flatMap((hold): readonly Pause[] =>
    hold.since === undefined ? [] : [{ from: hold.since, until: hold.until }])
  return addTo(addTo(start, minutes), pausedTime([...pauses, ...groundPauses(run, now)], start, now))
}

/**
 * **What the run does about a task that has gone quiet inside its backstop.**
 *
 * `completionOf` closes a task only once it is quiet for `idleSpan` **and**
 * past the backstop its minutes set, so a pane that stopped in minute two held
 * its row and its lock for the whole budget. Run `2026-10-02-midnight` ended
 * with 25 rows abandoned `no-signal-past-backstop`, and each had gone quiet
 * within minutes of starting: `st-tripo-amara-in-the-fight` painted last at
 * 00:24 and was abandoned at 02:35, ten more rows held the agent repo's lock to
 * their backstops, and `game-status-deck-stays-current` never started behind
 * them.
 *
 * So quiet is acted on before the backstop, in two steps:
 *
 * - **Quiet for `idleSpan` → one nudge.** The agent is told to finish or to
 *   write its sentinel. A pane that is still alive picks the work back up and
 *   its signals move again.
 * - **Quiet for `idleSpan` again after the nudge → abandoned** as
 *   `quiet-after-nudge`, which releases its lock.
 *
 * One nudge per task: a pane that recovered from one and went quiet later is
 * abandoned on the second quiet, because a task that stops twice is not
 * written into a loop of prompts. The nudge's own paint is a signal, so the
 * second quiet is measured from whichever is later.
 *
 * **Quiet is the four signals, and a pane reading `working` is never quiet.**
 * A working agent paints — Claude Code's spinner, Codex's elapsed timer — so a
 * pane that has painted nothing for twenty minutes is one herdr reads `idle` or
 * `done`. `working` is passed in from the run's own window reading for the
 * pane, where there is one, so a pane that says it is working is left alone
 * even when nothing reached `signals`.
 *
 * **A pane waiting on its own background command is not quiet.** It paints
 * nothing for as long as a full check takes, so by its signals alone it looks
 * stopped. Each sighting of the command restarts the quiet clock here. It is no
 * signal to `completionOf`, so an untimed lane retains its row backstop.
 *
 * **A usage limit is not quiet.** A Codex turn that ended on
 * `usage_limit_exceeded` leaves a `done` pane under a limit line, and six rows
 * waited 1.5 to 2 hours on that. `task.limited` holds the task until the reset
 * and then owes it one `continue`, as Decision 66 continues a Claude pane after
 * a hold. A nudge made before the hold does not count after it.
 */
export type Quiet =
  | { readonly kind: 'moving' }
  | { readonly kind: 'held-for-limit'; readonly until: Instant }
  | { readonly kind: 'continue' }
  | { readonly kind: 'nudge' }
  | { readonly kind: 'abandon'; readonly lastSignal: Signal }
  | { readonly kind: 'prompt-never-landed'; readonly lastSignal: Signal }

/**
 * `RunEvidence` and the nudges the run made. Optional, as on `RunState`: a
 * state built before them is one where nothing was nudged. The holds are
 * `RunEvidence`'s, because `completionOf` reads them too.
 */
export type QuietEvidence = RunEvidence & {
  readonly nudged?: readonly { readonly task: TaskId; readonly at: Instant }[]
  /** When each task's pane last showed a background command of its own. */
  readonly background?: readonly { readonly task: TaskId; readonly at: Instant }[]
}

export function quietOf(
  task: TaskId,
  run: QuietEvidence,
  now: Instant,
  /** Whether the run's latest window reading for this task's pane says `working`. */
  working: boolean,
): Quiet {
  const start = startedAt(run, task)
  if (start === null) return { kind: 'moving' }

  const hold = latestBy(holdsFor(run, task), (l) => l.until)
  if (hold !== null && now < hold.until) return { kind: 'held-for-limit', until: hold.until }
  const continued = run.rowPromptRetries?.find((retry) => retry.task === task && retry.prompt === 'continue-after-limit')
  if (continued !== undefined || hold?.owed === true) {
    if (continued === undefined || (!working && rowPromptDue(continued, run, now))) return { kind: 'continue' }
    if (!exhaustedRowPrompt(continued)) return { kind: 'moving' }
  }

  if (isGrounded(run)) return { kind: 'moving' }
  const last = latestSignal(signalsFor(run, task)) ?? {
    kind: 'went-working' as const,
    at: start,
  }
  const nudge = latestBy(
    (run.nudged ?? []).filter((n) => n.task === task && (hold === null || n.at >= hold.until)),
    (n) => n.at,
  )

  const command = latestBy((run.background ?? []).filter((b) => b.task === task), (b) => b.at)

  const quietSince = instant(Math.max(last.at, nudge?.at ?? 0, hold?.until ?? 0, hold?.continuedAt ?? 0, command?.at ?? 0))
  if (working || activeTimeSince(quietSince, run, now) < run.idleSpan) return { kind: 'moving' }

  const refused = continued ?? run.rowPromptRetries?.find((retry) => retry.task === task && retry.prompt === 'quiet-task')
  if (refused !== undefined && exhaustedRowPrompt(refused)) {
    return rowPromptInspectionOver(refused, run, now) ? { kind: 'prompt-never-landed', lastSignal: last } : { kind: 'moving' }
  }
  if (nudge !== null) return { kind: 'abandon', lastSignal: last }
  return refused === undefined || rowPromptDue(refused, run, now) ? { kind: 'nudge' } : { kind: 'moving' }
}

const latestBy = <T>(items: readonly T[], at: (t: T) => Instant): T | null =>
  items.reduce<T | null>((best, t) => (best === null || at(t) > at(best) ? t : best), null)
