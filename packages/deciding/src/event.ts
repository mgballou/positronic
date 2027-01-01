/**
 * §9 — the log is the state. §6 rule 1 — every transition is caused by an event
 * in the log.
 *
 * There is one append-only union here and one fold over it. `RunState` is a
 * **projection**, never a stored object, so rebuilding from the log after a
 * crash gives identical state and there is no in-memory-only flag for a crash
 * to lose. `reduce` is total, deterministic and pure: same `(state, event)`,
 * same answer, always — no clock, no randomness, no I/O, and lint enforces it.
 *
 * The fold itself is in `reduce.ts` and re-exported here, so a caller reads one
 * name and one import whichever file it is written in.
 *
 * Two rules from §5.2 and §9 are carried here rather than left to call sites:
 * a sentinel outranks run state, and a truncated final line is expected rather
 * than corruption.
 */

import type { Calibration, CalibrationSample, Spend } from './calibrate.js'
import { NOTHING_MEASURED, calibrateFrom, measuredDollars } from './calibrate.js'
import { CONTROL_VERBS } from '@positronic/records'
import type { ControlVerb } from '@positronic/records'
import type { InstallIdentity, RunnerUsageReading } from './usage.js'
import type { LockElsewhere, LockHold, RunnableVerdict, WorldEvidence } from './commitment.js'
import type { AbandonReason, CheckEvidence, HeldReason, ProducedArtifact, SentinelIndex, Signal } from './completion.js'
import { completionOf, latestSignal } from './completion.js'
import type { Effort, PoolsConfig, ReviewTiersConfig, TaskAgentsConfig } from './config.js'
import type { CodexAccountSnapshot, PoolBudgetReading } from './pool-budget.js'
import type { PoolHeldBy } from './pool-reader.js'
import type { WrittenRefusal } from './no-room.js'
import type { ScreenClass } from './screens/types.js'
import type { RunnerFaultName } from './task-agent.js'
import { MalformedLogLine } from './errors.js'
import type { AgentRef } from './agent.js'
import type { Fault } from './fault.js'
import type { Headroom, WindowHigh } from './headroom.js'
import type {
  AbsPath,
  AgentName,
  CostPerPoint,
  Dollars,
  Duration,
  EventId,
  Instant,
  LaneId,
  LockId,
  PaneId,
  Percent,
  RunId,
  SourceId,
  TaskId,
  Url,
  Zone,
} from './primitives.js'
import { dollars } from './primitives.js'
import type { Pause } from './max-life.js'
import type { RowPromptRetry } from './row-prompt-retry.js'
import type { PromptKind, PromptSlots } from './prompt.js'
import type {
  ExternalEvent,
  Origin,
  QueueEdit,
  QueueEditRejection,
  QueuedTask,
  Task,
} from './queue.js'
import { EMPTY_RUN_STATE, reduce } from './reduce.js'
import type { WeekReading, WindowReading } from './window.js'
import type { LaneRole, WeekPlan } from './week.js'
import type { WorkspaceAgeBasis, WorkspaceKeptWhy } from './sweep.js'
import type { ShadowDecision } from './typed-decision.js'
import type { LoggedProgressSignal, StallSignal, SupervisionLevel } from './supervision.js'
import type { DispatchRouting, RoutingResolutionRecord } from './routing.js'

/* --------------------------------------------------------------- phase -- */

/** §6's eleven states, exactly. */
export const PHASES = [
  'idle',
  'armed',
  'holding',
  'dispatching',
  'settling',
  'feed-queue',
  'reporting',
  'recovering',
  'degraded',
  'escalating',
  'stuck',
] as const

export type Phase = (typeof PHASES)[number]

/**
 * §6's diagram has three ways out of a run and does not name them. These are
 * the three edges it draws into `Reporting`, said as outcomes.
 */
/**
 * **A maximum life — a fourth way out, and it is not one of §6's three.**
 *
 * `overran` is the backstop below ending a run that outlived its maximum life.
 * It is separate from `deadline-passed` on purpose: that outcome is a night
 * that ran out of time and reported, which is the loop working. This one is a
 * phase that stopped converging, and reading it as `deadline-passed` is how the
 * 26 August daemon's twelve and a half hours would have gone into the log
 * looking ordinary.
 */
/**
 * **A person changed their mind — a fifth way out, and the only one nobody
 * has to wait for.**
 *
 * `stopped` is the `stop` control verb having landed. It is separate from
 * `finished` and from `stuck` for the same reason `overran` is separate from
 * `deadline-passed`: the outcome answers *why did this end*, and the answer
 * here is that he said so. A stopped run leaves rows in its queue unstarted,
 * so without this it reads `stuck` — a false alarm about the one ending that
 * went exactly as asked.
 */
/**
 * **The lane closed itself — a sixth way out, and the twin of
 * `deadline-passed`.**
 *
 * `lane-ended` is the pool the lane `endsWith` having reached its line, so
 * every row left was refused `lane-ended` and the run settled and reported. A
 * cutoff is a line in time and this is a line in budget; both are the lane's
 * own config saying *start nothing more*, and both are the loop working. Noon
 * has no cutoff, so before this the only reading left was `stuck`, and
 * `2026-10-03-noon` logged a run that closed on purpose under the word for one
 * that could not move.
 */
export const RUN_OUTCOMES = [
  'finished',
  'deadline-passed',
  'stuck',
  'overran',
  'stopped',
  'lane-ended',
  /**
   * The daemon died with the run open and `positronic settle` closed its log. Nothing ended it on
   * purpose, so no other word is true; it is not `stuck`, which is a daemon that is up and cannot move.
   */
  'crashed',
] as const
export type RunOutcome = (typeof RUN_OUTCOMES)[number] | `unanswered-escalation:${PromptKind}`

/**
 * A run ended on purpose, and by whom. One type because `RunState` and
 * `RecapData` both carry it and a recap that named a different *who* from the
 * log would be the worse of the two failures this closes.
 */
export type Stop = { readonly at: Instant; readonly by: Origin }

/**
 * **A run held on the ground, and by whom — the same two facts as a stop.**
 *
 * A separate name rather than `Stop` reused, because the two are read in
 * opposite directions: a stop is an ending and outranks everything, and a
 * grounding is a hold that the stop outranks. A reader who met `Stop` on
 * `grounded` would reasonably expect it to end the run.
 */
export type Grounding = { readonly at: Instant; readonly by: Origin }

/* ------------------------------------------------- what §5.3 still owes -- */

/**
 * §5.3 names `HoldReason` and lists no members. §5.2's `HELD_REASONS` is
 * already the list of conditions the spec names for a held answer — the window
 * full, the usage limit, a lock, no room, a fault's backoff — so this is that
 * list under §5.3's name rather than a second one beside it.
 */
export type HoldReason = HeldReason

/** §5.3 names `RecapKind` and lists no members. */
export type RecapKind = string

/**
 * §5.3, verbatim. The `Event` union cannot be written without it, because
 * §6.2's `recovery.accepted` carries the commands she returned.
 * `decide` — which produces these — is M1-12 through M1-14.
 */
export type Command =
  | {
      readonly kind: 'start-task'
      readonly task: TaskId
      /** Admission's selected link; absent on legacy/recovery commands. */
      readonly pool?: string
      readonly chainIndex?: number
      readonly waitedSeconds?: number
      /** The resolved routing answer used for this dispatch, when the row has a work kind. */
      readonly routing?: DispatchRouting
      /** The explicit model selected by the daemon's admission pass. */
      readonly model?: string
    }
  | { readonly kind: 'adopt'; readonly task: TaskId; readonly pane: PaneId }
  | { readonly kind: 'wrap-up'; readonly task: TaskId; readonly cutoff: Instant }
  | { readonly kind: 'nudge'; readonly task: TaskId; readonly attempt: 1 | 2 }
  | { readonly kind: 'abandon'; readonly task: TaskId; readonly why: AbandonReason }
  | { readonly kind: 'wake'; readonly prompt: PromptKind }
  /**
   * **Decision 66 — a cut-off task continues in place; it does not restart.**
   *
   * His words: *"when the limit resets, the in-progress tasks should get a
   * very simple 'continue your work where you left off before the usage limit
   * was exceeded' prompt … what was started always gets finished first,
   * simply, in-line where it began."*
   *
   * It carries the pane because that is the whole of it: the agent and its
   * context are still there, and the command is one prompt into the pane that
   * already holds the work. `start-task` would open a second pane against the
   * same task id, which is §7 row 32, and `requeue` is refused by design
   * because no event records it. Neither is what this is.
   */
  | { readonly kind: 'continue'; readonly task: TaskId; readonly pane: PaneId }
  | { readonly kind: 'hold-until'; readonly at: Instant; readonly why: HoldReason }
  | { readonly kind: 'requeue'; readonly tasks: readonly TaskId[] }
  | { readonly kind: 'publish'; readonly recap: RecapKind }

/**
 * §6.6. **`local-only` is a success, not a fault.** A recap on disk that he can
 * open is a delivered recap, and the local path ships beside the link always.
 */
export type Receipt =
  | {
      readonly kind: 'published'
      readonly url: Url
      readonly localPath: AbsPath
      readonly at: Instant
    }
  | { readonly kind: 'local-only'; readonly localPath: AbsPath; readonly why: string }

/** Inbound shapes, as the tag `control.received` records. */
export const INBOUND_KINDS = ['recovery', 'queue-edit', 'receipt', 'control', 'pool-cap-change', 'run-until'] as const
export type InboundKind = (typeof INBOUND_KINDS)[number]

/**
 * **M7-15 — the control verbs, as one list rather than as a union written
 * twice.**
 *
 * Contract rule 3 is that every verb the core accepts is one the agent can
 * send, and the health check that enforces it has to read the enum rather than
 * a copy of it — a copy is how one verb came to exist in the schema and nowhere
 * else without anything noticing. The `Inbound` schema builds its enum from
 * this array and the written type is its element type, so the schema, the type
 * and the check are one declaration. It sits here beside `INBOUND_KINDS`
 * because the verbs belong to the same shape those kinds name.
 *
 * Every verb here acts. A verb the fold would only write down is not accepted
 * at all (proposal 010, rule 7: no dead verbs); a person who wants a run held
 * sends `ground`.
 */
export { CONTROL_VERBS }
export type { ControlVerb }

/** Appendix A pins the count of open decisions and nothing else about them. */
export type Decision = { readonly id: number }

/**
 * §6.2 — *"every attempt already made, with its result"*, so she does not
 * repeat them.
 */
export type FaultAttempt = {
  readonly at: Instant
  readonly what: string
  readonly result: string
}

/**
 * §5.5's outcome without the projection. `QueueEditOutcome.applied` carries the
 * whole resulting queue, which is a state snapshot; the log records the verdict
 * and the reducer re-derives the queue, so history stays append-only.
 */
export type QueueEditResult =
  | { readonly kind: 'applied' }
  | {
      readonly kind: 'rejected'
      readonly why: QueueEditRejection
      readonly detail: string
    }

/** Why `headroom` could not answer. §5.1's three reasons. */
export type UnknownWhy = Extract<Headroom, { readonly kind: 'unknown' }>['why']

/**
 * What the push did, as the log records it. `PushOutcome` lives in
 * `packages/runtime` because it is the adapter's shape; this is the core's
 * reading of it, which is why `not-attempted` exists here and not there — a run
 * that never reached cleanup did not decline to push.
 */
export type PushReport =
  | { readonly kind: 'pushed'; readonly commits: number }
  /**
   * HEAD was level with its tracking ref, so the push was skipped. Lines
   * written before this member carry `pushed` with 0 commits instead, and
   * nothing folds either, so replay is unaffected.
   */
  | { readonly kind: 'up-to-date' }
  | { readonly kind: 'credentials-locked'; readonly detail: string }
  | { readonly kind: 'refused'; readonly detail: string }
  | { readonly kind: 'not-attempted'; readonly why: string }

/**
 * §6.2's `RecoveryOutcome`, plus the third thing that can happen to a proposal:
 * *"she proposes, the daemon accepts or rejects, and the log records both."* A
 * rejected proposal is in the record and is not an answer, which is what §7 row
 * 41's *first **valid** one wins* turns on.
 */
export type EscalationAnswer =
  | {
      readonly kind: 'recovered'
      readonly at: Instant
      readonly commands: readonly Command[]
      readonly what: string
    }
  | {
      readonly kind: 'stuck'
      readonly at: Instant
      readonly why: string
      readonly needsHim: boolean
    }
  | { readonly kind: 'rejected'; readonly at: Instant; readonly detail: string }

/**
 * §6.2 — an escalation is a round trip and both halves are in the log. The ask
 * is `fault.escalated`; the answer arrives as a file through the `Control` seam
 * and reaches the fold as `recovery.accepted`, `recovery.rejected` or
 * `recovery.stuck`.
 *
 * `asks` counts the times this escalation has been put to her, so §7 row 40's
 * *re-asked, once* is a number rather than a hope. `malformed` counts the
 * control files that would not parse, which is the same row's other half.
 */
export type Escalation = {
  readonly since: Instant
  /**
   * **Its prompt id** — the id of the `fault.escalated` that opened it, which
   * the prompt hands over as `{promptId}` and an answer names back as
   * `answers`. A re-ask is the same question, so it keeps the id.
   *
   * An answer carried nothing saying which prompt it answered, so a late copy
   * of an earlier answer closed whatever escalation was open and the real
   * answer was refused `already-answered`. An answer that names another id is
   * refused.
   *
   * Optional only because tests build escalations by hand: the fold sets it
   * from every `fault.escalated`, and every logged line carries an id, so a
   * replay of lines written before this field sets it too. Absent, no answer
   * is refused for the id it names.
   */
  readonly id?: EventId
  readonly prompt: PromptKind
  readonly asks: number
  readonly malformed: number
  /** In arrival order. §7 row 41 — the first valid one wins. */
  readonly answers: readonly EscalationAnswer[]
}

/**
 * F-52 — one kind of prompt, counted: how many times the run put it and how
 * many of those the harness accepted.
 */
export type PromptAsk = {
  readonly since: Instant
  readonly asks: number
  readonly landed: number
  /** The answer arrived while this ask still described work in progress. */
  readonly answeredAt?: Instant
}

/**
 * **Whether waiting for the five-hour window to roll is what starts the row.**
 *
 * The three answers the room can give, and the room is enough to give them:
 * `Headroom` has carried what a fresh window holds from the start, so the core
 * could always tell *not yet* from *not at this size*. It had nothing to say
 * either with.
 *
 * - `waits-for-the-roll` — a fresh window holds the cheapest ask and the run is
 *   still starting work when it arrives. Nothing needs doing unless it should
 *   start sooner.
 * - `bigger-than-a-window` — no window at the rate in force holds it, so no
 *   amount of waiting starts it. Its budget has to be revised, or it split.
 * - `cutoff-comes-first` — a fresh window would hold it, and the lane stops
 *   starting work before one arrives. This run will not start it.
 */
export type NoFitVerdict = 'waits-for-the-roll' | 'bigger-than-a-window' | 'cutoff-comes-first'

/** A row the money refused, and what it asks. `ask` is its budget, unshrunk. */
export type RowAsk = { readonly task: TaskId; readonly ask: Dollars }

/**
 * **There is room, and no remaining row fits in it** — everything a person
 * needs to act on the standstill, and nothing they would have to work out.
 *
 * The three numbers are the ones that make it actionable: what the window
 * holds now, what the cheapest refused row asks, and when the window rolls.
 * Without the third it is not clear whether waiting is the answer, which is why
 * `verdict` says it outright rather than leaving it to a subtraction.
 */
export type NothingFits = NothingFitsTheRoom | NothingFitsTheCutoff

export type NothingFitsTheRoom = {
  /**
   * Which limit refused every row. Absent is the room: lines written before the
   * cutoff's standstill existed carry none, and every one of them was this.
   */
  readonly by?: 'the-room'
  /** What the window holds for a new row now. Nothing is running, so none of it is committed. */
  readonly headroom: Dollars
  /** The cheapest row the money refused. The first in queue order on a tie. */
  readonly cheapest: RowAsk
  /** When the five-hour window rolls — the reset the chosen reading carries. */
  readonly rolls: Instant
  /** What a fresh window holds up to the ceiling, at the rate in force now. */
  readonly fresh: Dollars
  readonly verdict: NoFitVerdict
  /**
   * Every row the money refused, in queue order. With `rolls` it is the whole
   * of what makes two ticks the same standstill: a row added, dropped or given
   * a new budget is news, and so is a new window.
   */
  readonly rows: readonly RowAsk[]
}

/** A row the cutoff refused, and how long it says it needs. `needs` is its estimate, unshortened. */
export type RowNeeds = { readonly task: TaskId; readonly needs: Duration }

/**
 * **A seat is free, and no row that could take it would finish before the
 * cutoff** — the deadline's standstill, beside the room's.
 *
 * Run `2026-09-25-evening-push` sat with no agent running from 22:13 to its
 * 23:00 cutoff. Every row whose other gates were met was refused
 * `past-the-deadline` (`dm-open-branch-prs` at 90 minutes, the channel chain at
 * 120), and the two short rows were waiting on a marker nobody would write, so
 * the deadline never closed the queue and the run stayed in `Dispatching`. The
 * room was not the reason, so `nothing-fits` never fired, and `REFILL_MARGIN`
 * keeps `queue-empty` quiet in the last hour. He asked at 22:25: *"why is
 * nothing else running?"*
 *
 * The two figures that make it actionable are the time left and the shortest
 * estimate: a row that needs less than the one, queued now, takes the seat.
 */
export type NothingFitsTheCutoff = {
  readonly by: 'the-deadline'
  /**
   * From the tick that found it to the cutoff. Left out of what makes two ticks
   * the same standstill, because it shrinks on every one of them.
   */
  readonly left: Duration
  /** The shortest row the cutoff refused. The first in queue order on a tie. */
  readonly shortest: RowNeeds
  /**
   * Every row the cutoff refused, in queue order, and the whole of what makes
   * two ticks the same standstill: a row added, dropped or re-estimated is news.
   */
  readonly rows: readonly RowNeeds[]
  /**
   * Whether the cutoff has closed the queue — no row still waiting could finish
   * before it either — so the run goes on to `Settling` and its recap. `false`
   * is the evening push: rows waiting on something else keep the run
   * dispatching, and a row short enough, queued now, is started. It words the
   * prompt and does not make a new standstill when it turns.
   */
  readonly closing: boolean
}

/* ------------------------------------------------------------ run state -- */

/**
 * The projection. Everything derived stays derived: there is no `queue view`
 * field, no `finished` count, no cached headroom. `queueView` and `completionOf`
 * are how those are read.
 */
export type RunState = {
  readonly runId: RunId | null
  readonly lane: LaneId | null
  readonly phase: Phase
  readonly previousPhase?: Phase
  readonly zone: Zone
  /**
   * **What the run is spending against, seeded and then measured.**
   *
   * This was the seed and stayed it: `reduce` folded `calibration.sampled` to
   * `base` and the fit lived only in `calibrate(events, seed)`, which nothing
   * called. So every `headroom.dollars` of 29 August was an exact multiple of
   * the config seed, and the rate the run actually used was never written down.
   *
   * `calibration` beside it is the answer to *which rate was that* — §18's
   * `basis`, which existed and was read by nothing.
   */
  readonly rate: CostPerPoint
  /** The config seed, kept so a fit that learns nothing can fall back to it. */
  readonly seedRate: CostPerPoint
  /** The fit `rate` came from, and how many pairs it was fitted on. */
  readonly calibration: Calibration
  /** The pairs seen so far. `calibrateFrom` needs the run of them, not the last. */
  readonly samples: readonly CalibrationSample[]
  readonly ceiling: Percent
  /**
   * §6.5 — governs what may **start**, never what must end. **M6-01**: `null`
   * is a lane whose `until` is absent, and it reads as a deadline never
   * reached rather than as one already passed.
   */
  readonly deadline: Instant | null
  /**
   * The greatest maximum life granted by any earlier cutoff, including the
   * default for a run with no cutoff. Absent until the first cutoff change.
   */
  readonly previousMaxLife?: Duration
  /**
   * The latest cutoff this run has had, and `null` when it once had none. Running
   * rows wrap up at it. Absent until the first cutoff change.
   */
  readonly rowDeadline?: Instant | null
  readonly concurrency: number
  /** The configured default runner kind, used when a chain link omits `kind`. */
  readonly taskKind: string | undefined
  /** The frozen inference capacity table; absent means the legacy lane-only cap. */
  readonly pools: PoolsConfig | undefined
  /**
   * **The most recent budget reading per pool.**
   *
   * Keyed by pool name; absent or missing key means nobody has read that
   * pool yet. A pool with no entry is reported as unknown and never as zero
   * — the honest answer for a reader that has not run.
   *
   * Optional because a log written before this field is still a log, and
   * the empty map is the same thing as absent: no readings, no decisions.
   */
  readonly poolReadings?: Readonly<Record<string, PoolBudgetReading>>
  readonly codexAccount?: CodexAccountSnapshot
  readonly lastKnownCodexPlan?: string
  /** The frozen runner chain needed to map each task to its pool. */
  readonly taskAgents: TaskAgentsConfig | undefined
  /** The model ranking a `review` row's reviewer is chosen from; absent refuses every `review` row. */
  readonly reviewTiers: ReviewTiersConfig | undefined
  readonly idleSpan: Duration
  /** F-47 — ask for more work when the queue empties, until the deadline. */
  readonly refill: boolean
  /** §6.6 — how long `Reporting` holds for the recap's link before ending. */
  readonly recapWait: Duration
  /** Every task the run knows about. */
  readonly queue: readonly Task[]
  /**
   * **Every name this run owes a result for**, which is not the same as the
   * queue and not the same as what started.
   *
   * His specification, 25 August: *"all the sentinels defined as needed by what
   * is in the queue at the beginning of the noon run"*. `RecapFacts.expected`
   * was built from `started` instead, and the two disagree in exactly one case
   * — a queued task that never starts, for want of room or a cleared
   * precondition — where the run reported *9 of 9 wrote a sentinel* while three
   * tasks had never run. That reads clean and is not.
   *
   * A name is added when the run takes it into the queue and removed only when
   * an edit **deliberately withdraws** it. Taking only the first `queue.loaded`
   * would honour the letter of *at the beginning* and re-open the same blind
   * spot from the other side, because F-11 re-reads the queue every tick and a
   * task added at 02:00 is work the run owes too.
   */
  readonly owed: readonly TaskId[]
  readonly started: readonly TaskId[]
  /**
   * **When each task in `started` first started** — its first `task.started`,
   * or its `task.adopted` when that came first. Later attempts do not move it.
   *
   * `running[].since` answers the same question only while the task runs, and
   * `observe` dates a sentinel against it. A task abandoned before its file
   * landed had left `running`, so nothing dated the file and it was archived
   * unread; this is what dates it instead.
   *
   * Optional because a state built before the field is still one: the frozen
   * 23 August fixture builds its checkpoints by hand, and absent reads as no
   * start known. No event gains a field — it is folded from the `task.started`
   * lines every log already carries, so replaying an old log gets it too.
   */
  readonly firstStarts?: readonly { readonly task: TaskId; readonly at: Instant }[]
  readonly running: readonly {
    readonly wrapUpAsked?: boolean
    readonly task: Task
    readonly pane: PaneId
    readonly since: Instant
    readonly pool?: string
    readonly chainIndex?: number
    readonly waitedSeconds?: number
    readonly model?: string
  }[]
  /** Rows currently waiting on a saturated chain link, keyed by task. */
  readonly runnerWaits: readonly {
    readonly task: TaskId
    readonly pool: string
    readonly chainIndex: number
    readonly since: Instant
    readonly accountedSeconds: number
  }[]
  /**
   * Rows the daemon's pool admission refused on this tick, set by the daemon before it decides again and
   * never folded. `select` skips them: each took a seat in the lane that no start filled, so a later row
   * read `at-the-lane-cap` for as long as the pool stayed spent. They stay pending, so nothing reads them as
   * done or held.
   */
  readonly admissionRefused?: readonly TaskId[]
  /**
   * Runner kinds that last probed as faulted, refreshed each tick. A faulted
   * runner is skipped the same way a full pool is: `runnerAdmissionFor` falls
   * past it to the next chain link. Lines written before this field carry
   * none; nothing folds it, so replay is unaffected.
   */
  readonly runnerFaults?: readonly {
    readonly runner: string
    readonly fault: RunnerFaultName
  }[]
  /** Durable measurements used by `positronic pools`. */
  readonly poolStats: readonly PoolStat[]
  readonly sentinels: SentinelIndex
  readonly signals: readonly { readonly task: TaskId; readonly signals: readonly Signal[] }[]
  readonly spend: readonly { readonly task: TaskId; readonly spend: Spend }[]
  /** The install that owns this run's budget and usage ledger, when known. */
  readonly install?: InstallIdentity | null
  /** Runner readings scoped to `install`; absent on pre-metering state. */
  readonly usage?: readonly RunnerUsageReading[]
  /**
   * **The idle pools already asked about in their current idle stretch.** A
   * `queue-empty` sent for one pool (its `idlePool` slot) adds it; a row
   * started in the pool, or in a pool below it, takes it off, so the next
   * stretch asks again. Absent on a log written before the ask existed.
   */
  readonly idlePoolsAsked?: readonly string[]
  /**
   * **The first tick the chat pane's share of the night's spend passed its
   * limit** (`desk.share_passed`). The recap names the share from this.
   * Absent or `null` while the chat pane stayed under it.
   */
  readonly deskShare?: { readonly share: number; readonly limit: number; readonly at: Instant } | null
  readonly readings: readonly WindowReading[]
  /**
   * **The highest five-hour figure a working pane has painted for the window
   * running now** — see `WindowHigh`. `raiseHigh` folds it from every
   * `window.read` and `headroom` reads it, so the figure a prompt prints and
   * the figure a start is refused on come from one place, and neither can fall
   * back to a pane that stopped repainting.
   *
   * `null` is *no working pane has read this window*. Optional because a state
   * built before the field is still one: the frozen 23 August fixture builds
   * its checkpoints by hand and is not edited again, and absent reads as
   * `null`. No event gains a field — it is derived from the `window.read` lines
   * every log already carries — but replaying an old log now folds it, and a
   * log whose chosen reading fell below an earlier working figure replays more
   * cautiously than it ran.
   */
  readonly windowHigh?: WindowHigh | null
  /**
   * **When the five-hour window the run last read resets** — the chosen
   * reading's face, resolved when it was read. `recordReset` folds it from
   * every `window.read`, and unlike `windowHigh` it outlives the reset,
   * because the minutes after the reset are when it is needed: `justRolled`
   * reads it to tell a roll nobody has spoken through from a status bar that
   * changed shape.
   *
   * `null` is *no reading has named a reset*. Optional for the same reason as
   * `windowHigh`, and derived from the same `window.read` lines, so no event
   * gains a field.
   */
  readonly windowReset?: Instant | null
  /**
   * **The seven-day window, as the panes last painted it.**
   *
   * `null` is *nobody has read one*, which is not *nothing is spent*. Nothing
   * anywhere held this until now: the harness parsed the figure and dropped it,
   * so no run log carries one and the cap he was actually managing was
   * invisible to the loop that was spending against it.
   *
   * It has no reset face and is given none — see `weekReading`.
   */
  readonly week: WeekReading | null
  /**
   * **The weekly figure standing when this run started, and it never moves.**
   *
   * The first `week.read` this run accepted at or after `run.started`. A lane
   * running ahead of the night is capped at a budget *above* this figure —
   * `weekCapFor` — rather than at a share of the cumulative week, on his
   * correction of 2 September 2026. The share form compared 5.2 against a week
   * at 17 on day 2 and refused every row, so the lane could start nothing after
   * the first morning of any week.
   *
   * `null` is *nothing has been read since this run started*, which is not
   * *nothing is spent*: `weekCapFor` answers "no cap" for a day lane in that
   * state and no row is refused on it. Cleared by `run.ended` along with
   * `startedAt`, so the next run in the same log measures from its own start
   * instead of inheriting the last one's.
   *
   * A reading taken before `run.started` is deliberately not it: the run had
   * not begun, so it is not the figure the run began against.
   */
  readonly weekAtStart: WeekReading | null
  /** When the seven-day window turns over, and what a day of it is worth. */
  readonly weekPlan: WeekPlan
  /**
   * **Which consumer this run is.** The night is bounded by the window; a lane
   * running ahead of it is bounded by a share, so that it cannot leave the
   * night nothing.
   */
  readonly weekRole: LaneRole
  /**
   * Every weekly figure this run has read, oldest first.
   *
   * The percent is cumulative across the week, so a **day's own** spend is only
   * computable as a difference — and a difference needs the reading standing at
   * the day's boundary, not just the newest one. Short by construction: a
   * `week.read` is appended when the figure moves, and a weekly percent moves a
   * point an hour at most.
   */
  readonly weekReads: readonly WeekReading[]
  /** Which days this run has already flagged, so it flags each of them once. */
  readonly daysOver: readonly number[]
  /**
   * **Whether the weekly cap is being overridden.**
   *
   * *"If override is on, then things can continue to run forward as much as
   * time allows."* It suspends the weekly cap and nothing else: the five-hour
   * ceiling, the lane deadline and the concurrency cap all still govern, and
   * each of them is a limit about a different thing.
   *
   * Seeded from the lane and moved by `week.override_set`, so it can be turned
   * on at 03:00 by a file in the control drop rather than only before midnight.
   */
  readonly weekOverride: boolean
  /**
   * **The line an override holds the week to**, or `null` for the full lift.
   *
   * *"Claude runs to 85% tonight"* is an override that still stops somewhere:
   * the day's share is lifted and the week is held to the line he named. Read
   * only while `weekOverride` is on; set by `week.override_set` with a `pct`,
   * and cleared by a bare override or `restore-week-cap`.
   */
  readonly weekOverridePct: Percent | null
  /**
   * The pool whose spent line ends the lane, seeded from `lanes.<lane>.endsWith`
   * and `null` when the lane names none, as every run before the field did.
   * Nothing folds it after the claim.
   */
  readonly endsWith: string | null
  /** The ending budget crossed its line during this run, as reconstructed from the log. */
  readonly endingBudgetReached: boolean
  readonly world: WorldEvidence
  readonly holdUntil: Instant | null
  /**
   * **The standstill this run has already said, so it says it once.**
   *
   * Set by `run.nothing_fits` and read by `decide`, which compares the
   * standstill it sees now against this one and stays silent while they are
   * the same — the way `daysOver` keeps a day flagged once. Cleared by a
   * `task.started`, because a run that started something was not standing
   * still, and one that stops again has a new standstill to report.
   *
   * `null` when the run has not reached one, or has moved since.
   */
  readonly nothingFits: (NothingFits & { readonly at: Instant }) | null
  readonly fault: {
    readonly fault: Fault
    readonly since: Instant
    readonly attempts: readonly FaultAttempt[]
  } | null
  /**
   * Every fault this run raised, in order. `fault` above is the one still open;
   * this is what §5.4's `broke` reports, and it outlives `recent`'s fifty.
   */
  readonly faults: readonly { readonly fault: Fault; readonly at: Instant }[]
  /**
   * §7 row 1 — *"run id has no live owner"*. A daemon that boots, replays a log
   * holding a claim with no end, and takes the claim itself has produced a
   * second `run.claimed` on the same run id. Counted here and reset by
   * `run.ended`. It witnesses a dead predecessor rather than a dead process,
   * which is the weaker claim.
   */
  /**
   * F-35 — what this run's recap is called. The lane for a scheduled run, and
   * the name it was started under for an unscheduled one. `RecapKind` is a
   * string because §5.3 names the type and lists no members.
   */
  readonly title: RecapKind
  readonly claims: number
  /**
   * When the **current** owner took the run. Work started at or after it was
   * started by this owner and is not an orphan, however many claims the log
   * carries. Without it every task started after a recovery reads as abandoned
   * by a dead predecessor and draws a `orphan-adopted` prompt that is not true.
   */
  readonly claimedAt: Instant | null
  /**
   * **A maximum life — when the *run* began, which is not when its owner took it.**
   *
   * `claimedAt` moves on every claim, so a successor daemon that adopts a run
   * reads its own start and not the run's. `run.started` is appended once —
   * `supervise` returns before it when the log already holds one — so this survives a
   * recovery and is the only field a maximum life can be measured against.
   *
   * `null` before the run starts and again after it ends.
   */
  readonly startedAt: Instant | null
  /**
   * **A maximum life — the backstop, once it has fired.**
   *
   * Set by `run.overran` and read for two things: the event is emitted once
   * rather than every tick, and `mayRefill` stops, so a run that is ending on
   * the backstop cannot ask for more work on its way out.
   */
  readonly overran: { readonly at: Instant; readonly phase: Phase } | null
  /**
   * **A stop that stops — who ended this run on purpose, and when.**
   *
   * Set by `run.stopped` and cleared by `run.ended`, the way `overran` is. It
   * is read in four places and each is one clause of what he asked for: nothing
   * refills, nothing starts, the queue counts as closed so the run reaches
   * `Settling`, and `Settling` reports rather than going back for work. A manual
   * stop leaves running work alone. The original lane deadline still applies.
   *
   * `by` is on the state rather than only in the log because the recap has to
   * name him: a run that ended because a person said so, reported as though its
   * work ran out, is the record 6 September did not have.
   */
  readonly stopped: Stop | null
  /**
   * **Grounded — the run holds for surgery, and is still the same run.**
   *
   * His words, 23 September 10:13 PM: *"we grounded the plane, fixed things,
   * and are going to put it back on the tarmac to keep right on going."* Until
   * this the only verb that stopped a run ended it, so surgery meant `stop` and
   * a recap, or a hard kill and hoping the dead-claim path took the run back.
   *
   * Set by `run.grounded` and cleared by `run.ungrounded` or `run.ended`. While
   * it stands nothing new starts and nothing asks for more work, and the run
   * does not report: `Settling`, `FeedQueue` and an unasked `Reporting` all hold
   * where they are. What is already running goes on — a continue after a hold
   * is still sent — and the maximum-life backstop still governs, because a
   * grounding nobody lifts is exactly the phase that never leaves.
   *
   * **A stop outranks it.** Grounded and then stopped is a person who decided
   * the surgery ends the night, and `decide` reads `stopped` first.
   */
  readonly grounded: Grounding | null
  /** Closed operator holds, replayed from ground/unground/stop. */
  readonly groundPauses?: readonly Pause[]
  /** Failed supervision prompts in the current pane. The archive remains in `undelivered`. */
  readonly rowPromptRetries?: readonly RowPromptRetry[]
  /** §7 row 8 — an orphan is adopted once, and the budget goes back on it. */
  readonly adopted: readonly TaskId[]
  /**
   * Queue rows this run refused at load, and why. **A refusal is recorded once
   * per id**, which is what this field is for: the queue is re-read every tick,
   * so a row the file still holds is refused again on every one of them.
   *
   * It is also what the recap reads to say the queue had a defect in it, which
   * is the whole point of catching this at the reader. Before it, a 33-character
   * task id reached `harness.start()`, was refused as an invalid agent name, and
   * escalated as a harness fault — a true sentence about the wrong layer, and one
   * that never reached whoever wrote the row.
   */
  readonly refusedRows: readonly { readonly row: string; readonly why: string }[]
  /** Queue-file refusals still owed to the run pane, including changed reasons for the same id. */
  readonly pendingLoadRefusals?: readonly { readonly row: string; readonly why: string }[]
  /**
   * **Queue files that did not parse on the last read, and why.** A file joins
   * on `queue.fileRefused` and leaves on `queue.fileRead` — when it parses, or
   * when it is deleted — so the log says each once per stretch it stays bad
   * rather than once a tick.
   *
   * It is what stops an unread file reading as a finished one. Its rows are
   * not in `queue`, and a queue whose rows are all resolved is a run that
   * settles — so while a file stands here, a run that has nothing to start
   * waits for it rather than ending. On 24 September that was a zero-byte
   * proposal beside a good `tasks.json`, which ended a `noon` run in its first
   * tick.
   *
   * Absent on a state folded from a log written before these events, which
   * holds none, so replay of an older log is unchanged. Read it as `[]`.
   */
  readonly unreadFiles?: readonly { readonly file: string; readonly why: string }[]
  /**
   * **Rows held at claim, and what would lift each hold.** A row joins on
   * `task.held` and leaves on `task.unheld`; while it is here `decide` does not
   * propose it, so it takes no seat from the rows behind it. The daemon reads
   * `file` again each tick for `cwd`, which is why both ride on the row.
   *
   * Absent on a state folded from a log written before these events, which
   * holds none, so replay of an older log is unchanged. Read it as `[]`.
   */
  readonly heldRows?: readonly {
    readonly task: TaskId
    readonly cwd: string
    readonly file: string
    readonly why: string
  }[]
  /**
   * **The refusal last written for each waiting row**, so a tick writes
   * `run.no_room` only when a row's reason changes. A row leaves it when it
   * starts, is held or is abandoned, so a reason that comes back later is news
   * again. Readers that want a row's current reason or when it began read it
   * here: `recent` holds fifty events and a quiet reason scrolls out of it.
   *
   * Absent on a state built by hand and until the first `run.no_room` is
   * folded. Read it as `[]`.
   */
  readonly noRoom?: readonly WrittenRefusal[]
  /** Terminal queue edits the differ ignored, keyed so a re-read logs each once. */
  readonly ignoredEdits?: readonly { readonly key: string; readonly why: QueueEditRejection }[]
  /**
   * **The queue as the lane's files last said it**, which is not the queue.
   *
   * The daemon diffs the files against this every tick. It used to diff them
   * against `queue`, so an edit that reached the run any other way — an `add`
   * or a `drop` through the control folder — read as a difference from the file and
   * was undone on the next tick, logged `applied` both times. The adversarial
   * review of 24 September, row 12.
   *
   * Set by `queue.loaded`, and moved by each `queue.edited` or
   * `queue.editIgnored` the queue file asked for, applied or refused — see
   * `fileQueueAfter`. An edit from anywhere else leaves it alone, which is the
   * point. Absent on a state built by hand rather than folded from a log; read
   * it as `queue`, which is what the diff was always taken against.
   */
  readonly fileQueue?: readonly Task[]
  /** §6.2 — the escalation that is open, and what has come back on it. */
  readonly escalation: Escalation | null
  readonly openDecisions: readonly Decision[]
  /** §6.2 — the tail an escalation hands her, so she sees the shape. */
  readonly recent: readonly Event[]
  /** Commits made unsigned after the signing agent exceeded its bounded wait. */
  readonly unsignedCommits?: readonly { readonly task: TaskId; readonly message: string; readonly at: Instant }[]
  /** §9 — a truncated final line was dropped on replay. */
  readonly droppedTail: boolean
  /**
   * F-15 — how long the log was quiet before this owner claimed it, when that
   * was longer than a healthy loop's silence. `null` on an ordinary boot.
   *
   * Cleared on entering `Recovering`, because by then the run has read it and a
   * permanent flag would send it round the same edge for ever — the mistake
   * `unadopted` was written to avoid.
   */
  readonly sleptThrough: Duration | null
  /**
   * **When the daemon last decided.** Not folded from the log: the daemon sets it on the
   * state it hands `decide`. A run that is only waiting writes nothing for hours, so the
   * gap between log lines cannot say whether the loop stopped; this can.
   */
  readonly lookedAt?: Instant
  /**
   * F-16 — everything the run tried to say and could not. It accumulates for
   * the whole run and is never cleared: a prompt that did not land stays not
   * landed, and the recap is where it is finally said.
   */
  readonly undelivered: readonly {
    readonly prompt: PromptKind
    readonly to: AgentName
    readonly why: string
    readonly at: Instant
  }[]
  /**
   * F-49, widened by F-52 — every prompt this run has put, counted against how
   * many of them landed, one row per kind.
   *
   * A question that was put and a question that landed are two numbers, and
   * *re-asked* is only a fact when both are counted. This started as
   * `refillAsk`, which counted `queue-empty` alone; the night of 26 August is
   * why it counts all of them. Eighty-four `queue-empty` asks went out into a
   * pane that did not exist and one landed, while the `harness-unreachable`
   * escalation that failed to deliver was never put again — the run sat in
   * `Escalating` waiting for an answer to a question nobody had heard.
   *
   * A missing row is *never asked*. `landed > 0` is *delivered, and the run is
   * now waiting on the answer rather than on the delivery*. `landed === 0` with
   * a count is *put, and it did not reach her*, which is what `askAgain` in
   * `decide.ts` re-offers, up to `RESEND_CAP`.
   *
   * The fold drops a row when the question it asked is void: `queue-empty` on
   * `queue.loaded` and on an applied `queue.edited`, any escalation's prompt on
   * the `fault.escalated` that opens a fresh one, and `precondition-expired` on
   * any event that changes which rows wait on the world.
   */
  readonly asked: Readonly<Partial<Record<PromptKind, PromptAsk>>>
  readonly abandoned: readonly {
    readonly task: TaskId
    readonly why: AbandonReason
    readonly at: Instant
  }[]
  /**
   * **Every pane the run took off the usage-limit menu**, from
   * `pane.resumed_after_limit`, oldest first.
   *
   * `endedSinceBlocked` reads it: a pane raised as `agent-blocked` on the menu
   * and resumed since has no dialog left to answer, though its task never left
   * `running`. On 27 September `amara-landmark-refit` was escalated off the
   * menu after the pane had come back.
   *
   * Optional because a state built before the field is still one, and absent
   * reads as no resume. Folded from a line the log already carries, so
   * replaying a log written before the field gets it too.
   */
  readonly resumed?: readonly {
    readonly task: TaskId
    readonly pane: PaneId
    readonly at: Instant
  }[]
  /**
   * **Every nudge the run made to a quiet task**, from `task.nudged`, oldest
   * first. `quietOf` reads it: a task quiet for `idleSpan` is nudged once, and
   * quiet for `idleSpan` again after that is abandoned.
   *
   * Optional because a state built before the field is still one, and absent
   * reads as no nudge. `task.nudged` was always written and never folded, and
   * before this field nothing produced one, so a log written before it replays
   * to the same state.
   */
  readonly nudged?: readonly { readonly task: TaskId; readonly at: Instant }[]
  /**
   * When each task's pane last showed a background command of its own, from
   * `task.background_seen`. `quietOf` reads it and `completionOf` does not, so a
   * command that hangs keeps no row past its backstop.
   */
  readonly background?: readonly { readonly task: TaskId; readonly at: Instant }[]
  /**
   * **Every task the run is holding for a usage limit**, from `task.limited`
   * and `block.held`. `quietOf` neither nudges nor abandons one before `until`,
   * and `completionOf` does not abandon one at its backstop either.
   *
   * `owed` is a `continue` the core still has to send once `until` passes. A
   * `task.limited` owes one: nothing else will pick that pane back up. A
   * `block.held` does not, because the held interaction is already shown in
   * Claude Code's menu, where a second sentence would land in the dialog. A
   * `continue-after-limit` sent or undelivered to
   * the task pays the debt, so it is asked once.
   *
   * Optional because a state built before the field is still one, and absent
   * reads as nothing held. `block.held` folded nothing before this, so a log
   * carrying one replays to a state that holds that pane until its reset — and
   * no decision before this read it, so nothing such a log decided changes.
   */
  readonly limited?: readonly {
    readonly task: TaskId
    readonly until: Instant
    readonly owed: boolean
    /** The observed reset, which can precede the hold deadline. */
    readonly resetAt?: Instant
    /** The pool the limit shuts to new work. Absent on lines written before it was recorded. */
    readonly pool?: string
    /** `until` is a wait before the meter is asked again, not a reset anybody read. */
    readonly guessed?: true
    /** When the `continue` this hold owed was sent, so the screen it has not repainted yet is not a new limit. */
    readonly continuedAt?: Instant
    /**
     * When the hold was written, from the line's own `at`, so `completionOf`
     * can give a held task back the minutes it spent held. Every line carries
     * an `at`, so a log written before this replays with it; a state built by
     * hand without it gives back nothing.
     */
    readonly since?: Instant
  }[]
  readonly locks: readonly LockHold[]
  /**
   * §7 row 32 — every name this run found more than one pane for, newest kept.
   * The recap reads it. It accumulates rather than holding only the latest,
   * because a night that hit the ambiguity twice on two names has two things
   * to say and not one.
   */
  /**
   * F-14 — what the repo looked like when the run let go. `null` until the run
   * reaches cleanup, which is a different statement from *clean*.
   */
  readonly settled: {
    readonly dirty: readonly string[]
    readonly push: PushReport
    readonly at: Instant
  } | null
  /**
   * The recap this run wrote, and whether the link ever came back.
   *
   * The first launchd run ended ninety seconds after publishing, and the
   * receipt arrived after `run.ended` — so the log records the recap as
   * `local-only` although it was published. F-10 stopped the publish blocking
   * the tick, which was right, and left nobody alive to receive the upgrade.
   *
   * `Reporting` reads this: it holds until `delivered`, or until `recapWait`
   * runs out. The loop keeps ticking throughout — it is the phase that waits,
   * not the shell.
   */
  readonly recap: {
    readonly kind: RecapKind
    readonly at: Instant
    /** The local copy named by the first `recap.published`; absent in old state. */
    readonly localPath?: AbsPath
    /** A link came back. */
    readonly delivered: boolean
    /**
     * **F-40 — somebody answered, whatever they said.**
     *
     * `delivered` is about a link and only a link, so a `local-only` receipt
     * left `Reporting` waiting the full `recapWait` for one the agent had just
     * said was not coming. The first probe run sat there ten minutes after the
     * answer landed.
     *
     * The daemon's own `local-only` — the publisher's fallback when the agent
     * would not take the prompt at all — is **not** an answer and does not set
     * this. That distinction is the whole field: the run keeps waiting when
     * nobody has replied, and stops when somebody has.
     */
    readonly answered: boolean
  } | null
  /**
   * **Desk prompts handed to a pane whose outcome is not logged yet**, one
   * entry per `prompt.putting` that no `prompt.sent` or `prompt.undelivered`
   * has followed. Empty between ticks in a daemon that is alive; non-empty at
   * a `run.claimed` only when the last owner died holding a prompt, and that
   * claim folds each one into `asked` as landed and clears the list.
   *
   * Optional, and absent means empty: a state built before the field, or a
   * log written before `prompt.putting` existed, has nothing in flight.
   */
  readonly putting?: readonly PromptKind[]
  /**
   * **A publish begun and not yet answered.** Set by `recap.publishing` and
   * cleared by `recap.published`. `interrupted` is set by a `run.claimed`
   * that finds it still open — the owner that began it died before the
   * receipt — and `Reporting` then waits for an answer rather than
   * publishing a second page.
   *
   * Optional, and absent means `null`: nothing written before the field
   * began a publish that this can see.
   */
  readonly publishing?: {
    readonly kind: RecapKind
    readonly at: Instant
    readonly interrupted: boolean
  } | null
  readonly ambiguities: readonly {
    readonly name: AgentName
    readonly chose: AgentRef
    readonly alsoNamed: readonly AgentRef[]
    readonly at: Instant
  }[]
  /** Every routed choice, including later step-ups. Optional on old hand-built states. */
  readonly routing?: readonly RoutingProjection[]
}

export type RoutingProjection = RoutingResolutionRecord & { readonly at: Instant }

/** §6.2 — *"the last 50 log events"*, and no more. */
export const RECENT_LIMIT = 50

/** The fields a fresh run has no sensible default for. Everything else is empty. */
export type RunSeed = {
  /** Optional for logs written before runner metering; new installs always set it. */
  readonly install?: InstallIdentity
  readonly zone: Zone
  /** How long `Reporting` holds for the recap's link before ending the run. */
  readonly recapWait: Duration
  readonly rate: CostPerPoint
  readonly ceiling: Percent
  /** M6-01 — `null` is a lane with no cutoff. */
  readonly deadline: Instant | null
  readonly concurrency: number
  readonly taskKind?: string
  readonly pools?: PoolsConfig
  readonly taskAgents?: TaskAgentsConfig
  readonly reviewTiers?: ReviewTiersConfig
  readonly idleSpan: Duration
  /**
   * F-47 — whether an emptied queue is a question or an ending. `until` is the
   * cutoff: §6.5 makes the deadline govern what may start, and refilling is
   * starting.
   */
  readonly refill: boolean
  /**
   * §5.1's other window. Config's, because the reset cadence and the reserve
   * are both decisions rather than measurements — see `week.ts`.
   *
   * Optional, and `DEFAULT_WEEK_PLAN` when it is absent, for the reason
   * `REFILL_MARGIN` and `WINDOW_CEILING_PCT` are defaults: a seed written
   * before this field still names a run, and the default is the cadence that
   * was measured rather than a value the core invented.
   */
  readonly week?: WeekPlan
  /**
   * Which consumer this run is — the night, or a lane running ahead of it.
   * Settled when the run claims, from the hours the lane keeps, so it does not
   * move when the clock crosses 08:00 mid-run.
   */
  readonly weekRole?: LaneRole
  /**
   * Whether the lane was armed with the weekly cap overridden — the planned
   * half of row 5. The live half is `week.override_set`, because a lane setting
   * is frozen here at claim time and cannot answer a night already running.
   */
  readonly weekOverride?: boolean
  /**
   * The pool whose spent line ends the lane on every pool (`lanes.<lane>.endsWith`).
   * Absent, nothing ends it; a seed written before this field is still a valid one.
   */
  readonly endsWith?: string
}

export type PoolStat = {
  readonly pool: string
  readonly starts: readonly { readonly chainIndex: number; readonly count: number }[]
  readonly waitedSeconds: number
  readonly saturationFalls: number
  readonly faultFalls: number
}

/* ----------------------------------------------------------- the union -- */

type Base = { readonly id: EventId; readonly at: Instant }

/**
 * A prompt found text in the assistant's input box that did not come back
 * after delivery. The length is enough to audit the interruption without
 * putting private, half-written prose in the run log.
 */
export type PromptDraftUnrestored = {
  readonly agent: AgentName
  readonly length: number
}

/**
 * A decision or a command caused this one, so §9's *"why did it do that"* is
 * answerable and §5.6's *"who steered"* is a fact in the log rather than a way
 * of describing it.
 */
type Caused = Base & {
  readonly origin: Origin
  readonly causedBy: EventId | null
}

/**
 * Which armed override a line is about: the night it was armed for, as the
 * date a run id carries (`2026-09-25`), and when it was armed.
 *
 * `night` is `null` for an arming made for the lane's next run, whichever run
 * that turned out to be — an early start or one started by name. Lines written
 * before that form carry a date, and nothing folds the mark, so replay is
 * unaffected.
 */
export type ArmedMark = { readonly night: string | null; readonly at: Instant }

/**
 * Why a task the run considered did not start — named for the reader, not for
 * the log's arithmetic. Three names come from `runnable` (§5.9's own order:
 * preconditions, then the lock, then the money) and two belong to the run
 * rather than to the task: §6.5's deadline governs what may start, and §5.3's
 * concurrency governs how many may run at once.
 *
 * Declared beside `Event` rather than in `decide` because the event is what
 * carries it out of the core. A name added to `RunnableVerdict`'s blocked arm
 * joins this union with no further work.
 */
export type Refusal =
  | Extract<RunnableVerdict, { readonly kind: 'blocked' }>['why']
  | 'past-the-deadline'
  | 'at-the-lane-cap'
  | 'at-the-pool-cap'
  | 'at-the-parent-pool-cap'
  | 'runner-faulted'
  /**
   * **A pane on this pool showed its usage limit, and the reset has not come.**
   * It clears by the clock at that reset (`poolLimitedUntil`), with no pane
   * running. It is not `runner-faulted`: nothing is wrong with the runner.
   */
  | 'pool-usage-limited'
  | 'pool-budget-reached'
  /**
   * **The pool is spent past its whole pot**, not merely at its ceiling — a
   * Codex account whose `used_percent` reads 105. It clears the way
   * `pool-budget-reached` does, when the window rolls, and it is named apart
   * so the log says how far past the whole the account went: `run.no_room`
   * carries the points in `overdrawnBy`. At exactly 100 a pool is at its
   * ceiling, not overdrawn.
   */
  | 'pool-overdrawn'
  /**
   * **The row pinned its chain to pools none of its runners use.**
   *
   * The only refusal in this union that no passage of time can clear. A full
   * pool empties, a deadline is tonight's, a week cap resets — a pin that names
   * `codex` where the chain says `codex-luna` is wrong in the same way on every
   * tick until somebody edits the row. It is tested directly after
   * `run-stopped` and ahead of every cap for that reason: masked behind
   * `at-the-lane-cap` it would read all night as *the lane was busy*, which is
   * true of the lane and a lie about the row.
   */
  | 'pin-names-no-runner'
  /**
   * **No link in the row's chain names a runner that can start its model.**
   *
   * `servedChainFor` drops a link that pairs a runner with another runner's
   * model once the default and `taskKind` are merged in — Codex on
   * `claude-opus-5`, Claude on `gpt-6-luna` — because that pane would open on
   * a 400. When that leaves nothing, the row is refused by this name. Like a
   * bad pin, no wait clears it: somebody has to edit the row or the config.
   */
  | 'no-runner-serves-its-model'
  /**
   * **The row names a work kind the release routing table has no entry for.**
   *
   * The records contract refuses the spelling at the file, so this is the door
   * a hand-built state or an older log comes in by. It is a refusal of the row
   * and not a thrown error, because one typo must not end the tick for every
   * valid row beside it. Somebody edits the row; no wait clears it.
   */
  | 'unknown-work-kind'
  /**
   * **The row's work kind forbids the model it would start on** — visual work
   * on Luna, after row, class and default precedence. A row that names the
   * model in its own `agent` is refused even with a link to spare; a class or
   * default link is cut, and the row is refused only when nothing is left.
   */
  | 'work-kind-forbids-model'
  /**
   * **The row would start on a model the person blocked** (`taskAgents.blocked`,
   * FM-HP-04). A row that names the model in its own `agent`, or whose reviewer
   * is one, is refused even with a link to spare; a class, default or routed
   * link on one is cut, and the row is refused only when nothing is left. No
   * wait clears it: somebody edits the row or the list.
   */
  | 'model-blocked'
  /**
   * **A `review` row has no reviewer strictly above its author's model** — the
   * row names no `authorModel`, the list ranks none, the author is already the
   * top tier, or no `reviewTiers` is configured. It fails closed: a review on
   * the author's own tier is not independent. Somebody edits the row or the
   * config; no wait clears it.
   */
  | 'review-tier-refused'
  /**
   * **The row names a pool the config benches, or every link it has is one.**
   *
   * `pools.<name>.benched` takes a pool out of play for the whole run, and the
   * run's config is frozen at claim, so no wait clears this either: somebody
   * edits the row or unbenches the pool before the next run. A row that only
   * reaches a benched pool through its class is not refused — that link is
   * cut and the row runs on the rest — unless nothing is left.
   */
  | 'pool-benched'
  /**
   * **The seven-day window is spent up to this day's share of it.**
   *
   * It belongs to the run rather than to the task, like the deadline and the
   * concurrency cap, and it is the most durable of the three: a five-hour
   * window comes back in hours and a deadline is tonight's, but a weekly cap
   * may not clear for four days. That is why it is named first when more than
   * one refusal is true — it is the one a reader most needs to see.
   */
  | 'week-cap-reached'
  /**
   * **A person stopped the run, so nothing else may start.**
   *
   * It outranks every other reason and is tested before them, which is the
   * opposite of how the rest of this union is ordered. The others are facts
   * about a task the run would still like to start — this one is the run being
   * over. A stopped night that logged `lock-held` against its last three rows
   * would read as a night that wanted them and could not have them.
   */
  | 'run-stopped'
  /**
   * **The run is grounded, so nothing new starts until it is put back.**
   *
   * Second only to `run-stopped`, and for the same reason: every other refusal
   * is a fact about a row the run would like to start, and this one is the run
   * choosing not to start anything. Unlike a stop it lifts — the row is still
   * pending, and the first tick after `unground` starts it.
   */
  | 'run-grounded'
  /**
   * **The pool that ends this lane is spent, so nothing starts on any pool.**
   *
   * Third, after a stop and a grounding, for the same reason: every other
   * refusal is a fact about a row, and this is the lane being over. A row
   * with room in its own pool is refused for Claude's line, not for its own
   * arithmetic. It does not lift until the pool's window rolls.
   */
  | 'lane-ended'

/**
 * **Who is standing in the way, when the refusal is a lock.**
 *
 * `runnable` already knows this — its blocked arm carries the `lock` and the
 * `by` — and `refusalFor` narrowed the verdict to its `why` and dropped both.
 * So a lock refusal logged the same four fields as a money refusal and read
 * like one: at 12:2x on 28 August four tasks were refused `lock-held` on the
 * `atlas` lock while the agent holding it sat on a confirmation dialog, and
 * nothing in the log said which agent that was, let alone that it was waiting
 * on a person. Read back, the run looks like a lock working correctly.
 *
 * `lastSignal` is the honest answer to *what is it doing* from inside a pure
 * `decide`: no `Event` records a lifecycle reading, so the core cannot say
 * `blocked`, but it can say what it last heard from the holder and when. A
 * lock held by a task whose newest signal is an hour old is the shape of this
 * fault, and `null` — a holder that has never signalled at all — is a stronger
 * one still.
 */
export type LockHolder = {
  readonly lock: LockId
  readonly task: TaskId
  readonly lastSignal: Signal | null
  /**
   * Row 34 — the run holding the lock, when it is another run on this machine.
   * Absent when the holder is this run's own task, and on every refusal
   * written before the field; nothing folds it, so replay is unaffected.
   * `lastSignal` is always `null` beside it, because this run hears nothing
   * from another run's agents.
   */
  readonly run?: RunId
}

export type Event =
  /** §7 row 12 — the `O_EXCL` claim. The second dispatcher refuses. */
  /**
   * **F-35 — `title` is what the recap is called, and it is in the log.**
   *
   * A run id is the local date and the lane, so a second run of a lane on one
   * day claims an id whose log already ends in `run.ended` — the daemon
   * replays it, sees the ending, and stops without doing anything. That made
   * the whole build a two-runs-a-day machine by accident rather than by
   * decision, and there is no reason for it: a run is a thing you may want to
   * start now.
   *
   * So an unscheduled run is named, the name goes in the id, and the same name
   * titles the recap. It is an event field rather than a `RunSeed` field
   * because it is a fact about *this* run rather than configuration: a
   * successor daemon replaying the log learns what the run was called without
   * being handed the same flag twice.
   *
   * A claim written before this field existed has none, and `reduce` reads the
   * lane for it — which is what a scheduled run's title is anyway.
   */
  | (Caused & {
      readonly kind: 'run.claimed'
      readonly runId: RunId
      readonly lane: LaneId
      readonly title: RecapKind
    })
  | (Caused & {
      readonly kind: 'run.started'
      /**
       * **The cutoff this run started against, so a restart cannot move it.**
       *
       * The seed computes the deadline as the next `until` at or after the
       * instant it is planned from, and a successor daemon builds its own seed.
       * Planned from its own clock at 08:10, a midnight run put back on its own
       * id was handed the next day's 08:00, started rows all day, and held the
       * lane so the next night's start was refused. The log is what a successor
       * replays, so the deadline is written here once and `reduce` takes it over
       * whatever the successor's seed says.
       *
       * Absent on a line written before the field, and then the seed's deadline
       * stands, which is what replay did before. `null` is a lane with no cutoff
       * (M6-01). Nothing else folds it.
       */
      readonly deadline?: Instant | null
      /** Automatic scheduled release refresh outcome, written before this run starts. */
      readonly releaseNote?: string
    })
  /**
   * **A run has a maximum life, and this is it saying so.**
   *
   * The 26 August midnight daemon was alive at 12:41 against a lane whose
   * cutoff was 08:00 — twelve and a half hours, 395 MB, a 10.5 MB log growing
   * at thirty-five events a minute, in `Settling` since 07:35 with no phase
   * change after it. A person killed it. §6.5 is untouched and stays untouched:
   * the deadline governs what may **start** and never what must end. This is a
   * different bound and it fires far outside where a healthy run lives.
   *
   * It carries what a reader of the log needs to name the defect: the phase the
   * run could not leave, how long it had been alive against what it was
   * allowed, and what it was still holding when it gave up.
   */
  | (Caused & {
      readonly kind: 'run.overran'
      readonly phase: Phase
      readonly alive: Duration
      readonly limit: Duration
      readonly running: readonly TaskId[]
      readonly locks: readonly LockId[]
      readonly fault: Fault['kind'] | null
    })
  /**
   * **The `stop` verb, arrived — a person ending the run on purpose.**
   *
   * It carries nothing but its `Caused` fields, and that is the whole shape:
   * `origin` is who said it, `at` is when, and everything else a reader wants
   * is already in the log beside it. `run.overran` carries the phase and what
   * the run was holding because the backstop is a defect report and the phase
   * is the defect. A stop is not a defect, so there is nothing to diagnose.
   *
   * Appended once. `RunState.stopped` is the log remembering, so a second file
   * changes neither the answer nor who gave it — the first person to say stop
   * is the one the recap names.
   */
  | (Caused & { readonly kind: 'run.stopped' })
  /**
   * **The `ground` verb, arrived.** Only the `Caused` fields, for `run.stopped`'s
   * reason: who and when is the whole of it. A second one while grounded keeps
   * the first person's name, the way a second stop does.
   */
  | (Caused & { readonly kind: 'run.grounded' })
  /**
   * **The `unground` verb, arrived — the run is put back.** It clears
   * `RunState.grounded` and nothing else, so the run picks up in whatever phase
   * it was holding in. One that arrives on a run that is not grounded changes
   * nothing and is still written, because a person said it.
   */
  | (Caused & { readonly kind: 'run.ungrounded' })
  /**
   * **`run until`, arrived: a person moved this run's cutoff.** It replaces
   * `RunState.deadline`, so it governs what may start and never what must end.
   * The last one written stands, and it is in the log, so a restart keeps it.
   */
  | (Caused & { readonly kind: 'run.until_set'; readonly until: Instant })
  | (Caused & { readonly kind: 'run.ended'; readonly outcome: RunOutcome })
  | (Caused & { readonly kind: 'phase.entered'; readonly phase: Phase; readonly from: Phase })
  /** §5.3's `hold-until`, once taken. Nothing else moves `holdUntil`. */
  | (Caused & {
      readonly kind: 'run.held'
      readonly until: Instant
      readonly why: HoldReason
    })
  | (Caused & { readonly kind: 'queue.loaded'; readonly tasks: readonly Task[] })
  /**
   * A row the queue reader would not hand on, and the rest of the queue ran.
   *
   * Its own kind rather than a rejected `queue.edited`, because an edit is
   * something a writer asked the run to do and this is the reader declining to
   * carry a row at all. It also stops the log filling: the diff that produces
   * an edit is recomputed every tick, so a row that is refused every tick would
   * write an event every tick. This is appended once per id per run — see
   * `RunState.refusedRows`.
   */
  | (Caused & {
      readonly kind: 'queue.rowRefused'
      /** The raw string off the file. It is not a `TaskId` — that is the point. */
      readonly row: string
      readonly why: string
      /**
       * Set when admission refused the row on a pool's figure: the pool, which
       * may be a parent of the row's own. The four fields are absent on every
       * other refusal and on lines written before them, and nothing folds them.
       */
      readonly pool?: string
      /** Which limit held the pool. Absent for a window that is neither five hours nor a week, which `window` names. */
      readonly heldBy?: PoolHeldBy
      /** The window that held the pool, by the name its reader gave. */
      readonly window?: string
      /** Why the pool's reader has no figure, opening with the field at fault. */
      readonly detail?: string
    })
  /**
   * A queue file the reader could not parse, and the rest of the lane was read.
   *
   * Its own kind rather than a `queue.rowRefused`, because there is no row to
   * name — the file did not parse far enough to have any — and because a file
   * can be read again a tick later, which a refused row never is. Appended
   * once each time the file goes bad, and ended by `queue.fileRead`; see
   * `RunState.unreadFiles`.
   */
  | (Caused & {
      readonly kind: 'queue.fileRefused'
      /** The path the reader tried. */
      readonly file: string
      readonly why: string
    })
  /**
   * A file `queue.fileRefused` named is no longer refused: it parsed, and its
   * rows are the queue's, **or it is gone.**
   *
   * One kind for both, because the run acts on nothing else: either way the
   * file drops out of `RunState.unreadFiles` and stops holding the run. A
   * deleted bad file that logged nothing would hold it for good, since nothing
   * reads the file again. The line does not say which it was. A fixed file's
   * rows follow as `queue.edited` `add` lines; a deleted one has none to bring.
   */
  | (Caused & { readonly kind: 'queue.fileRead'; readonly file: string })
  | (Caused & {
      readonly kind: 'queue.editIgnored'
      readonly edit: QueueEdit
      readonly why: 'already-resolved'
    })
  | (Caused & {
      readonly kind: 'queue.edited'
      readonly edit: QueueEdit
      readonly outcome: QueueEditResult
    })
  | (Caused & {
      readonly kind: 'task.starting'
      readonly task: TaskId
      readonly attempt: number
    })
  | (Caused & { readonly kind: 'task.start_pane'; readonly task: TaskId; readonly pane: PaneId; readonly attempt: number })
  | (Caused & {
      readonly kind: 'task.started'
      readonly task: TaskId
      readonly pane: PaneId
      /**
       * **The model and effort the agent was started on**, so the recap and a
       * cost reading can say what ran where. Set from `agentFor` at the start
       * site; `null` means no flag was passed and the agent took the CLI's
       * default — no table, no entry for the class, or a task kind other than
       * claude. Lines written before these fields carry neither, and nothing
       * folds them, so replay is unaffected.
       */
      readonly model?: string | null
      readonly effort?: Effort | null
      /** The pool, priority position and accumulated wait at this start. */
      readonly pool?: string
      readonly chainIndex?: number
      readonly waitedSeconds?: number
      /**
       * **The links of the row's chain whose runner cannot start their model**,
       * which `servedChainFor` took out before the walk, so this start went
       * past them without falling. Set from `droppedLinksFor` at the start
       * site, and absent when none were dropped. Without it a crossed link in
       * the middle of a class chain was named only by `doctor`. Lines written
       * before this field carry none, and nothing folds it, so replay is
       * unaffected.
       */
      readonly dropped?: readonly {
        readonly runner: string
        readonly model: string
        readonly why: string
      }[]
    })
  /** A Herdr wait opens, learns a command, clears, or reaches the report threshold. */
  | (Caused & {
      readonly kind: 'task.pane_wait'
      readonly task: TaskId
      readonly pane: PaneId
      readonly rowSince: Instant
    } & (
      | {
          readonly wait: 'blocked'
          readonly command: string | null
          /** The first blocked observation. Absent on the event that opens the wait. */
          readonly blockedAt?: Instant
        }
      | { readonly wait: 'cleared' }
      | { readonly wait: 'escalated'; readonly command: string | null; readonly waited: Duration }
    ))
  /** §7 row 8 — adopted next tick, budget re-attached. */
  | (Caused & { readonly kind: 'task.adopted'; readonly task: TaskId; readonly pane: PaneId })
  | (Caused & {
      readonly kind: 'task.nudged'
      readonly task: TaskId
      readonly attempt: 1 | 2
    })
  /**
   * **A pane's footer showed a command of its own still running.** A pane
   * waiting on one paints nothing and does not read `working`, so this is all
   * that says it is at work. `evidence` is the footer row read.
   */
  | (Caused & { readonly kind: 'task.background_seen'; readonly task: TaskId; readonly evidence: string })
  /**
   * **A quiet pane is showing a usage limit, and the run waits for its reset.**
   *
   * Codex ends a turn on `usage_limit_exceeded` with one line and a `done`
   * pane, and nothing else says so. On 2 October six Codex rows did that at
   * 03:15 and 06:06 and sat to their backstops, 1.5 to 2 hours on. The line is
   * read when the run goes to nudge the pane, and it is held in place of the
   * nudge: `quietOf` leaves the task alone until `until` and then owes it one
   * `continue`.
   *
   * `resets` is the time the line named, resolved in the run's zone, or the one
   * the meter gave. `until` is a minute past it, because a pane prints its reset
   * to the minute and the window opens at some second inside that minute. When
   * neither named one, `guessed` is set and both are a short wait, after which
   * the meter is read again. `detail` is the screen.
   *
   * `task.limited` is the whole answer to a limit: it raises no fault, and the
   * row is neither nudged nor abandoned while it stands.
   *
   * Folded into `RunState.limited`. Lines written before it existed carry none.
   */
  | (Caused & {
      readonly kind: 'task.limited'
      readonly task: TaskId
      readonly pane: PaneId
      readonly resets: Instant
      readonly until: Instant
      readonly detail: string
      /** The pool the limit shuts, so nothing starts on it even if every pane exits. */
      readonly pool?: string
      /** No reset could be read: `until` is a wait before asking again, not a reset. */
      readonly guessed?: true
    })
  /**
   * **A row whose pane is gone at the reset goes back to the queue.** There is no
   * pane to `continue`, so its slot is freed and the row starts again. It was not
   * abandoned: the limit stopped it.
   */
  | (Caused & { readonly kind: 'task.limit_requeued'; readonly task: TaskId; readonly pane: PaneId })
  /**
   * **A pane held on a limit is running a turn before its reset.** Somebody
   * bought credits or used a banked reset. Every hold on its pool ends now; the
   * other held rows are still owed their `continue`.
   */
  | (Caused & { readonly kind: 'task.limit_lifted'; readonly task: TaskId; readonly pool: string })
  | (Caused & {
      readonly kind: 'task.abandoned'
      readonly task: TaskId
      readonly why: AbandonReason
      readonly lastSignal: Signal
    })
  | (Caused & {
      readonly kind: 'task.start_attempt_failed'
      readonly task: TaskId
      readonly attempt: number
      readonly message: string
      readonly code?: string
      /**
       * The pane's last readable screen when the harness refused the start,
       * read before its workspace closed. `null` means no read succeeded.
       * Lines written before it existed, and failed `task.started` writes,
       * carry none.
       */
      readonly screen?: string | null
    })
  | (Caused & {
      readonly kind: 'task.start_failed'
      readonly task: TaskId
      readonly attempts: number
      readonly message: string
      readonly code?: string
    })
  | (Caused & {
      readonly kind: 'progress.seen'
      readonly task: TaskId
      readonly signal: LoggedProgressSignal
      /** When this record also carries the following paint, `at` is the paint time. */
      readonly outputAt?: Instant
    })
  | (Caused & {
      readonly kind: 'stall.seen'
      readonly task: TaskId
      readonly signal: StallSignal['kind']
      readonly count: number
      readonly evidence: string
      readonly level: SupervisionLevel
    })
  | (Caused & { readonly kind: 'task.wrap_up_asked'; readonly task: TaskId; readonly cutoff: Instant })
  | (Caused & { readonly kind: 'task.supervision_resumed'; readonly task: TaskId })
  | (Caused & { readonly kind: 'task.status_asked'; readonly task: TaskId; readonly evidence: string })
  | (Caused & { readonly kind: 'task.status_answered'; readonly task: TaskId; readonly status: string })
  | (Caused & { readonly kind: 'task.approach_asked'; readonly task: TaskId; readonly evidence: string })
  | (Caused & {
      readonly kind: 'task.stepped_up'
      readonly task: TaskId
      readonly fromModel: string | null
      readonly fromEffort: Effort | null
      readonly toModel: string
      readonly toEffort: Effort | null
    })
  | (Caused & {
      readonly kind: 'task.stuck'
      readonly task: TaskId
      readonly evidence: string
      readonly branch: string
      readonly lastStatus: string | null
    })
  /**
   * A start that did not happen because the id had already written its
   * sentinel. Carries the sentinel's path, so the log says *which* file made
   * the start unnecessary rather than only that one did.
   *
   * A skip is not an abandonment and not a refusal: nothing was started, so
   * there is nothing to close, and no room was short. It changes no state — the
   * task is already `resolved` in `queueView` — and exists so the night can be
   * read afterwards. Five of these would have replaced five ghost panes on
   * 2026-08-26-midnight.
   */
  | (Caused & {
      readonly kind: 'task.skipped'
      readonly task: TaskId
      readonly sentinel: string
    })
  /**
   * **A row held at claim, because its runner would open into a dialog.**
   *
   * A Codex row in a directory `~/.codex/config.toml` does not trust: Codex
   * asks about the directory and the question eats the prompt (19 September).
   * Codex trust is his setting and the daemon never writes it, so the row is
   * held rather than started. Not a `queue.rowRefused`, which is for good: a
   * held row is still in the queue and starts on the tick after the directory
   * is trusted, which `task.unheld` says. Folded into `RunState.heldRows`;
   * appended once per stretch the row stays held, not once a tick.
   */
  | (Caused & {
      readonly kind: 'task.held'
      readonly task: TaskId
      /** The directory the pane would have opened in. */
      readonly cwd: string
      /** The file that was read and did not trust it. */
      readonly file: string
      readonly why: string
    })
  /** The file now trusts the held row's directory, so the row may start again. */
  | (Caused & { readonly kind: 'task.unheld'; readonly task: TaskId })
  /**
   * A runner in the priority chain could not start, and the daemon moved to
   * the next. The task is not abandoned — only this runner is skipped — and
   * the event names the runner, the fault and what comes next.
   *
   * Folds to `base`: a record, not a state change. The task stays pending
   * until a runner in the chain succeeds at `task.started`.
   */
  | (Caused & {
      readonly kind: 'runner.skipped'
      readonly task: TaskId
      readonly runner: string
      readonly fault: RunnerFaultName
      readonly next: string
      readonly pool?: string
      readonly chainIndex?: number
    })
  | (Caused & {
      /** A row is held on a saturated pool; `since` never resets across links. */
      readonly kind: 'runner.waited'
      readonly task: TaskId
      readonly pool: string
      readonly chainIndex: number
      readonly since: Instant
      readonly waitedSeconds: number
    })
  | (Base & {
      /** One observation of the queue's ongoing waits, for the loop's clock. */
      readonly kind: 'runner.waits_observed'
      readonly count: number
      /** Present when the old per-row observations would have moved waits into a different order. */
      readonly order?: readonly TaskId[]
    })
  | (Caused & {
      /** A row fell to the next chain link because this pool was saturated. */
      readonly kind: 'runner.fell'
      readonly task: TaskId
      readonly pool: string
      readonly chainIndex: number
      readonly nextPool: string
      readonly waitedSeconds: number
    })
  /**
   * The daemon probed its runners and recorded which are faulted. Replaces
   * `runnerFaults` on state — a snapshot, not accumulated.
   */
  | (Caused & {
      readonly kind: 'runner.probed'
      readonly faults: readonly {
        readonly runner: string
        readonly fault: RunnerFaultName
      }[]
    })
  /**
   * §5.9 — *"and log the refusal"*. The old dispatcher logged nothing when it
   * considered a task and found no room, which is why that hour needed
   * calibration arithmetic to explain instead of a log line. Emitted **every
   * time** a task is considered and refused.
   *
   * **`why` is the refusal and the rest is the arithmetic.** The name the
   * dispatcher refused by rides here; the money rides beside it, so one event
   * answers both *what stopped this* and *what the numbers were when it did*.
   * Without the name a deadline refusal and a lock refusal are both a
   * `shortfall` of nothing, and 4,732 of the 8,560 refusals on the midnight run
   * of 26 August read exactly that way — headroom $24.50, committed $3.69,
   * shortfall 0, refused. Lines written before this carry no `why`; nothing
   * folds it, so replaying them is unaffected.
   */
  | (Caused & {
      readonly kind: 'run.no_room'
      readonly task: TaskId
      readonly why: Refusal
      readonly headroom: Headroom
      readonly committed: Dollars
      readonly shortfall: Dollars
      /**
       * Set only when `why` is `lock-held`, and `null` otherwise — a deadline
       * or a money refusal has no holder and inventing one would be a lie the
       * reader has to unpick. Lines written before this field carry none, and
       * the fold reads that as no holder.
       */
      readonly holder: LockHolder | null
      readonly detail?: string
      /** The saturated pool for either pool-cap refusal; absent for old reasons. */
      readonly pool?: string
      /**
       * Points past the whole pot — `5` for a pool read at 105% — set only when
       * `why` is `pool-overdrawn`, so the refusal says by how much and not only
       * that. Absent on every other refusal. Lines written before this field
       * carry none; nothing folds it, so replaying them is unaffected.
       */
      readonly overdrawnBy?: number
      /**
       * **Which limit holds the pool**, set on `pool-budget-reached` and
       * `pool-overdrawn` when the pool's reading names it: `five-hour`, `week`
       * or `day-share`. They clear on different clocks, and the refusal used to
       * carry only `headroom`, which is the Claude window's and says nothing
       * about a Codex pool. Absent for a pool whose reader does not name it (a
       * Claude pool) and on lines written before this field; nothing folds it,
       * so replaying them is unaffected.
       */
      readonly heldBy?: PoolHeldBy
    })
  /**
   * **There is room, and no remaining row fits in it.**
   *
   * The state had no name. `window-exhausted` is for a spent window and
   * `queue-empty` for an empty queue, and this is neither: the window has room,
   * nothing is running, and every row the money was asked about asked for more
   * than the room holds. A long lane with cheap rows early and expensive rows
   * late reaches it routinely.
   *
   * It is recoverable — the window rolls, or a row's budget is revised — but
   * only if somebody is told. On `2026-08-29-noon` nobody was: between 14:02
   * and 16:50 the run wrote `run.no_room` 620 times for each of its two rows
   * and put no prompt anywhere.
   *
   * **Appended once per standstill**, with a `run.no_room` line for each row
   * whose reason is new on the tick that found it. `RunState.nothingFits` is
   * what remembers, so the ticks after
   * append nothing until the standstill changes. Lines written before this
   * kind existed carry none; nothing but `nothingFits` folds it, so replaying
   * an older log decides exactly what it decided before.
   *
   * `by: 'the-deadline'` is the same question asked of the cutoff rather than
   * the room — `NothingFitsTheCutoff` says why. Lines written before it carry
   * no `by`, and each of them is the room's; the fold stores what it is given
   * and nothing else reads the field, so replay is unaffected.
   */
  | (Caused & { readonly kind: 'run.nothing_fits' } & NothingFits)
  /**
   * The daemon's own observation. §5.2: `Completion.finished.at` reads `seenAt`
   * and never the `at` inside the file, because two of the four sentinels of
   * 23 August were stamped three hours late with the wrong offset attached.
   */
  | (Base & {
      readonly kind: 'sentinel.seen'
      readonly verdict?: 'PASS' | 'FAIL'
      readonly task: TaskId
      readonly seenAt: Instant
      readonly outcome: string
      readonly next: string | null
      /** Optional for replaying event lines written before artifacts were recorded. */
      readonly produced?: readonly ProducedArtifact[]
      /** Optional for replaying event lines written before sentinel checks were recorded. */
      readonly checks?: readonly CheckEvidence[]
      /**
       * `blocked` when an adopted row's agent wrote the old engine's record with
       * `status: blocked`. The old engine took such a record as the task's end and went on
       * with the run; so does this one, and the recap says the task was blocked. Absent is done.
       */
      readonly status?: 'blocked'
    })
  | (Base & { readonly kind: 'signal.seen'; readonly task: TaskId; readonly signal: Signal })
  | (Base & { readonly kind: 'window.read'; readonly readings: readonly WindowReading[] })
  /**
   * **The seven-day window, which had no event.**
   *
   * Its own kind rather than a field on `window.read`, because the two are read
   * under different rules and putting them on one line would invite the second
   * to be treated like the first. A five-hour reading is current because its
   * reset face resolves inside the window's own length; the weekly figure has
   * no face at all and is current because its reset is a configured cadence.
   * `isCurrent` must never be pointed at this.
   *
   * Appended when the figure changes rather than every tick: the loop ticks
   * every fifteen seconds and a weekly percent moves a point an hour at most.
   */
  | (Base & {
      readonly kind: 'week.read'
      readonly percent: Percent
      /** Which pane painted it. There is no face to record beside it. */
      readonly from: PaneId
      /**
       * **When the seven-day window resets, as the instrument said it does.**
       *
       * There is no face to record, but there can be an instant: an instrument
       * that reports its resets as epochs states this one outright, where a
       * scraped status line carries no weekly reset at all.
       *
       * Optional, defaulting to `null`, which is *nobody read one*. A line
       * written before this field carries none and folds to the same `null`;
       * nothing decides on it, so an older log replays to exactly the state it
       * replayed to before.
       */
      readonly resetAt?: Instant | null
    })
  /**
   * **A fall the instruments confirm, which is the window reissued in place.**
   *
   * The sibling of `week.read_rejected`, and the two exist because a payload
   * can tell apart what a scrape could not. *"7 day does not fall"* was the
   * right rule for a bare percentage: the only fall a scrape can show is a pane
   * that has not painted yet. Two or more **live** panes painting the lower
   * figure at one tick, with the reset instant unmoved, is the window being
   * reissued — his 4 September reading, *"we treat this as day four and we can
   * spend up the usage."* `classifyWeekFall` is where the two are told apart.
   *
   * Its own kind rather than a `week.read` with a flag, because a run whose
   * figure went **down** is the thing anybody reading the log afterwards will
   * want to find, and a rule that has been overruled once should be visible in
   * the record the next time it is argued about.
   */
  | (Base & {
      readonly kind: 'week.reissued'
      /** The reissued figure, which is lower than the one it replaces. */
      readonly percent: Percent
      /** Which pane painted it, the same as on `week.read`. */
      readonly from: PaneId
      /**
       * The reset the instrument stated, which had to be unchanged for this to
       * be a reissue at all. `null` is *nobody read one* — reachable only from
       * an instrument that agrees with another on the figure and states no
       * reset, which no producer in this repo can currently be.
       */
      readonly resetAt: Instant | null
      /**
       * **How many live readings painted the lower figure within two points.**
       * At least two, by construction; carried so the record says how well
       * corroborated the fall was rather than only that it was.
       */
      readonly agreeing: number
    })
  /**
   * **The instrument's reset and the configured cadence disagree.**
   *
   * A signal and nothing else: `reduce` folds it to no change at all. The day
   * index counts from `budget.week.resets`, which is his decision, so an
   * observed reset does not move any arithmetic. But an account whose window
   * really did roll to another day would show up here first and nowhere else —
   * the old shape could not raise it, because a scrape states no reset and two
   * things that cannot both be read cannot disagree.
   *
   * Raised for a gap of more than an hour, which leaves a clock change and a
   * lenient rounding below the threshold. `resetDisagreement` in `week.ts` is
   * the test and carries both figures.
   */
  | (Base & {
      readonly kind: 'week.reset_moved'
      /** The next reset `budget.week.resets` implies. */
      readonly configured: Instant
      /** The next reset the instrument stated. */
      readonly observed: Instant
    })
  /**
   * **A weekly figure that fell, which is a pane and not a window.**
   *
   * *"7 day does not fall, something was incorrect."* A freshly resumed agent
   * paints `7d 0%` until its first response returns, and a 0 recorded as a
   * measurement is worse than no measurement: everything downstream reads it as
   * room. Kept in the record rather than dropped, with the reason, because a
   * scrape that keeps being rejected is itself the finding.
   */
  | (Base & {
      readonly kind: 'week.read_rejected'
      readonly percent: Percent
      readonly from: PaneId
      readonly why: string
    })
  /**
   * **A day of the seven-day window that spent more than a seventh of it.**
   *
   * The flag he asked for first: *"there needs to be some feedback or a flag
   * around exceeding +14/15% on a given 'day'."* It is a **signal and not a
   * gate** — the cumulative cap is what stops the run, and a week can be
   * comfortably inside its total with one day inside it that ran hot. This is
   * how the log can say which.
   *
   * Appended once per day index per run, and only for a day whose opening this
   * run actually read: the weekly percent is cumulative, so a day's own spend
   * is a difference, and a run that started after the boundary has nothing to
   * subtract. That is *we cannot say*, which is not *the day spent nothing*.
   */
  /**
   * **The weekly cap, suspended or restored, by a person.**
   *
   * `seedFrom` freezes the lane's settings into the run seed when the run is
   * claimed, so a lane setting edited mid-run is inert — on 30 August he edited
   * `refill` while a run was live and nothing read it. An override that can
   * only be set before midnight cannot answer the night it is needed, so this
   * is an event, arriving through §6.4's control drop like every other thing a
   * person says to a running run.
   *
   * `origin` carries who said so, which is what makes a recap able to say the
   * night ran past its cap deliberately rather than by a defect.
   */
  | (Caused & {
      readonly kind: 'week.override_set'
      readonly on: boolean
      /**
       * **Set when the override was armed ahead for this lane and night**, and
       * the claim took it from `var/armed/` rather than from the control drop.
       * `origin` is still whoever armed it; this says it was said before the
       * run existed, and which arming it was, so a restart that finds the same
       * file unarchived does not turn it on a second time.
       *
       * Absent on an override sent to a live run. Lines written before this
       * field carry none, and nothing folds it, so replay is unaffected.
       */
      readonly armed?: ArmedMark
      /**
       * **The line the override holds the week to**, from `--pct`. Absent is
       * the full lift. Only an override that turns the cap off carries one;
       * lines written before this field carry none and fold as the full lift.
       */
      readonly pct?: Percent
    })
  /**
   * **An override armed for a night that has already gone.**
   *
   * The lane's run for that night came and went without taking it — the
   * machine was off, the lane did not fire, or it was armed for the wrong date.
   * It is not carried into a later night: an approval was for the night it
   * named. Written by the lane's next run at its claim, with the origin of
   * whoever armed it, and the file is archived. Folds to nothing.
   */
  | (Caused & { readonly kind: 'week.override_expired'; readonly armed: ArmedMark })
  | (Caused & {
      readonly kind: 'week.day_over'
      /** 1 through 7, counted from the reset. */
      readonly day: number
      /** What the day has spent of the whole window, in points. */
      readonly spentPct: number
      /** What one day's share is, so the event carries its own comparison. */
      readonly sharePct: number
    })
  | (Base & {
      readonly kind: 'window.stale_ignored'
      readonly readings: readonly WindowReading[]
      readonly why: UnknownWhy
    })
  /**
   * §7 row 32, §13.1 — *"it always records the ambiguity"*.
   *
   * `resolveAgent` answers `ambiguous`, ranks the newest live pane first and
   * carries the loser in `alsoNamed`. M4-08 measured what happened next:
   * nothing. `supervise` treated `one` and `ambiguous` identically, no `Event`
   * carried a `Resolution`, and so the run resolved a genuine ambiguity
   * correctly and **silently**. Two panes answering to one name is exactly the
   * thing a recap should lead with, and it was the one claim M4-15 could not
   * meet.
   *
   * Appended only when the resolution was ambiguous. A single pane answering
   * to its own name on every tick is not news.
   */
  | (Base & {
      readonly kind: 'agent.resolved'
      readonly name: AgentName
      readonly chose: AgentRef
      readonly alsoNamed: readonly AgentRef[]
    })
  /** The selected family and effort for one queue row, before its model is resolved. */
  | (Base & RoutingResolutionRecord)
  /**
   * **The standing session was gone, and the daemon started it.**
   *
   * Nothing started that session before this. The midnight run of 7 October
   * claimed with its workspace holding an empty shell and no agent in it,
   * raised `no agent answers to <name>` and left 70 prompts undelivered before
   * a person started it at 9:14 AM. A desk prompt that finds no pane now
   * starts one, on `agent.kind`, `agent.env`, `agent.model` and `agent.effort`.
   *
   * `placement` says where: `existing-pane` is a bare login shell in the
   * workspace already labelled with the session's name, taken over, and `pane`
   * names it; `split` is a new pane beside `pane` in that workspace, which was
   * not bare and was left alone; `new-workspace` is a workspace made for it,
   * and `pane` is `null`. Nothing is closed in any of the three.
   *
   * It changes no state. Lines written before this carry none, and nothing
   * folds it, so replay is unaffected.
   */
  | (Base & {
      readonly kind: 'agent.started'
      readonly name: AgentName
      readonly ref: AgentRef
      readonly placement: 'new-workspace' | 'existing-pane' | 'split'
      readonly pane: string | null
    })
  /**
   * F-33 — the pane a finished task was working in has been closed.
   *
   * §9 did not have this because §8 had no way to close anything, so every task
   * the daemon ran left a live agent behind. The third launchd run ended with
   * seven alive and four of them done hours earlier.
   *
   * It changes no state and that is deliberate. Retiring is idempotent — an
   * agent already gone is a finished retirement — so replay does not need it to
   * be right. It is in the log because a night that closed four panes and said
   * nothing about it reads exactly like a night that closed none, and the next
   * morning's `agent_name_taken` has no explanation anywhere.
   */
  | (Base & {
      readonly kind: 'agent.retired'
      readonly task: TaskId
      readonly agent: AgentName
    })
  /**
   * An old herdr workspace, closed at the claim before the run dispatched
   * anything. `sweep.ts` says which workspaces qualify and why a run does this
   * at all: on 17 September 61 Claude Code sessions from days of runs held
   * 32.1 GB of a 48 GB machine, and it reset.
   *
   * `workspace` is herdr's id and `label` its label, which is there to be read
   * and decided nothing. `age` is a lower bound, and `basis` says which one:
   * the earliest logged event naming a pane in it, its id sorting before one
   * that is, or the oldest pane's `terminal_id` clock. `terminal` appears on
   * lines written from 22 September on and on none before; nothing folds
   * `basis`, so replay is unaffected. It changes no state. `sweep.ts` reads this run's own lines back so
   * a replay after a crash does not close the same id twice.
   */
  | (Base & {
      readonly kind: 'workspace.closed'
      readonly workspace: string
      readonly label: string
      readonly age: Duration
      readonly basis: WorkspaceAgeBasis
    })
  /**
   * An old herdr workspace the claim left open, and why. One line per
   * workspace past the limit that was not closed; a younger one gets none.
   * `detail` is herdr's refusal for `close-refused` and `null` for every other
   * reason. `task-unresolved` appears on lines written from 22 September on;
   * nothing folds `why`, so replay is unaffected. It changes no state.
   */
  | (Base & {
      readonly kind: 'workspace.kept'
      readonly workspace: string
      readonly label: string
      readonly age: Duration
      readonly basis: WorkspaceAgeBasis
      readonly why: WorkspaceKeptWhy
      readonly detail: string | null
    })
  /**
   * F-14, §7 rows 10 and 23 — the state of the repo when the run let go of it.
   *
   * M4-07 measured three adapters with no callers: nothing in the daemon called
   * `Workspace.push`, `dirtyPaths` or `indexLock`, so **a locked vault was
   * silent**, and so was a worktree left dirty. Across a full run the stub
   * `ssh` was invoked zero times.
   *
   * Row 23's rule is that uncommitted work at cleanup is *"kept and reported,
   * never discarded"*. Keeping it was already true because nothing deleted
   * anything. Reporting it needed somewhere to report to, and this is it.
   */
  /**
   * F-15, §7 row 25 — the machine slept, and the daemon went with it.
   *
   * `decide` reads the gap between the **last two events** in the tail, which
   * is the honest reading for a daemon that was frozen and thawed. M4-14 proved
   * that half works. It also measured the half that does not:
   *
   * > *"a machine that sleeps usually takes the daemon with it. When the
   * > successor comes up, `start()` appends `run.claimed` at *now* and the
   * > first tick appends `window.read` at *now*, so the last two events are
   * > milliseconds apart and the forty-five-minute gap sits one position back.
   * > Nothing sees it."*
   *
   * The entry's conclusion was that **the core is right and the shell hands it
   * the wrong pair.** So the shell reads the gap between the log's last event
   * and the claim it is about to append — before appending it — and says so
   * here. Then `decide` reads a fact rather than a coincidence of ordering.
   */
  | (Base & { readonly kind: 'machine.slept'; readonly gap: Duration })
  /** The daemon held because its append could not fit on the filesystem. */
  | (Base & { readonly kind: 'disk.full'; readonly since: Instant })
  /** The filesystem accepted writes again, after this many milliseconds. */
  | (Base & { readonly kind: 'disk.recovered'; readonly duration: Duration })
  /** A commit completed without a signature after the signing agent timed out. */
  | (Base & { readonly kind: 'commit.unsigned'; readonly task: TaskId; readonly message: string })
  /** One outcome for an attempt to recover the instance's standing chat. */
  | (Base & {
      readonly kind: 'chat.recovery'
      readonly outcome: 'started' | 'adopted' | 'refused'
      readonly why?: string
    })
  /**
   * F-16, M4-03 — **the daemon tried to say something and could not.**
   *
   * §8 gives `Harness.prompt` as the only way out and §6.4's `Control` is
   * inbound only, so the daemon's one voice runs through the seam most likely
   * to be broken when it has something to say. M4-03 calls that structural and
   * it is: there is no second channel in §8 to build.
   *
   * What there is no excuse for is the silence about the silence. Nine minutes
   * of a dead socket produced **zero `prompt.sent` events and zero records of
   * the attempt**, so a morning after a dead seam looked exactly like a morning
   * where the daemon had nothing to say. M3-17 is the same shape from the other
   * side: three `wake` commands lost because the repo had no assistant pane.
   *
   * This does not deliver anything. It makes the failure legible in the recap,
   * which is the difference between *nothing happened* and *I tried to tell you
   * three things.*
   */
  | (Base & {
      readonly kind: 'prompt.undelivered'
      readonly prompt: PromptKind
      readonly to: AgentName
      readonly why: string
      /** The cause on the matching intent, when this send tracked it explicitly. */
      readonly causedBy?: EventId | null
      /**
       * Set when this attempt went to a helper because the standing desk had
       * already refused the prompt this many times, and the helper would not
       * take it either — so `to` names the helper and not the desk, and a
       * reader can tell that from the line rather than from its neighbours.
       *
       * Lines written before the field carry none, and nothing folds it —
       * `recordAsk` counts the event and reads no other field of it — so
       * replaying a log written before 21 September 2026 is unaffected.
       */
      readonly reroutedAfter?: number
    })
  | (Base & {
      readonly kind: 'prompt.draft_unrestored'
      readonly agent: AgentName
      readonly length: number
    })
  | (Base & {
      readonly kind: 'workspace.settled'
      readonly dirty: readonly string[]
      readonly push: PushReport
    })
  | (Base & {
      readonly kind: 'cost.measured'
      readonly task: TaskId
      readonly spend: Spend
      readonly session?: string
      readonly paneUsage?: {
        readonly harnessDollars: Dollars | null
        readonly modelNames: readonly string[]
        readonly legacyDollars?: Dollars
      }
    })
  | (Base & { readonly kind: 'usage.read'; readonly reading: RunnerUsageReading })
  /**
   * A pane read `blocked` and nobody was woken, because the block was a refusal
   * the agent answers itself rather than a question anybody has to.
   *
   * Written because the 4 September proposal that asked for this detector
   * carried an empty `evidence` list: the run had escalated a false
   * `agent-blocked`, a helper had been opened to look at the pane, and there
   * was no event id to point at for the thing that did *not* happen. One line
   * per block that is written off is what makes the next one countable.
   *
   * `detail` is the pane's own refusal line, trimmed. It is quoted rather than
   * classified any further, because the reason a classifier gives is its
   * business and this only needs to have read it.
   */
  | (Base & {
      readonly kind: 'block.ignored'
      readonly task: TaskId
      readonly pane: PaneId
      readonly detail: string
    })
  /**
   * **A pane on the usage-limit menu is waiting for a reset, and nobody was
   * woken for it.**
   *
   * The menu is a `choice`, and until this line every `choice` was raised as
   * `agent-blocked` on its second reading. On 27 September that started the
   * escalation clock on a dialog only time or a banked reset could clear. Now
   * the menu is held while no reading shows room, and raised only if it is
   * still up once `until` has passed.
   *
   * `window` is the one that reads at its limit: `'week'` when the weekly
   * figure does, and `'five-hour'` otherwise, since the menu does not say
   * which. `resets` is that window's reset — for the week, the one an
   * instrument stated or else the configured cadence's next; for the five-hour
   * window, the reset the run last read. `until` is `WINDOW_SLACK` after it,
   * which is the time a pane gets to paint the room before the menu is raised.
   *
   * Written once per menu. The task was running and stays running; the fold
   * adds it to `RunState.limited` so the run does not nudge or abandon it as
   * quiet before `until`. Lines written before it existed carry none.
   */
  | (Base & {
      readonly kind: 'block.held'
      readonly task: TaskId
      readonly pane: PaneId
      readonly window: 'five-hour' | 'week'
      readonly resets: Instant
      readonly until: Instant
    })
  /**
   * **A pane on the usage-limit menu was sent Escape and the continue text,
   * because a reading taken since the menu went up shows room.**
   *
   * Claude Code's `/rate-limit-options` menu offers to wait until the reset it
   * names, and a banked reset makes that time wrong by days. On 27 September
   * six run panes sat on it after he used his, the log said nothing about
   * them, and the desk resumed each one by hand. This line is the resume, and
   * the `prompt.sent` for `continue-after-limit` that follows names it as its
   * cause.
   *
   * `reading` is the one that showed room: a working pane's, taken at or
   * after the tick the menu was first seen, with both windows below the limit
   * by more than two points. It is quoted whole so the resume can be checked
   * against the `window.read` it came from.
   *
   * Written once per pane per menu. The task was running and stays running,
   * so the fold leaves `running` alone and adds the pane to `resumed`, which
   * is how an `agent-blocked` raised off the menu clears once the pane is
   * back. Lines written before it existed carry none.
   */
  | (Base & {
      readonly kind: 'pane.resumed_after_limit'
      readonly task: TaskId
      readonly pane: PaneId
      readonly reading: Extract<WindowReading, { readonly kind: 'reading' }>
    })
  /**
   * **The daemon read a pane that waits for a key, and acted** (FM-PM-02,
   * FM-PM-03, FM-US-05). `keys` answered a screen the table knows, `resume`
   * closed a usage-limit menu once its reset passed, and `stop` closed a pane
   * at a screen nobody may answer for the person: a trust prompt, a dialog
   * with no known answer, or one whose answer did not take. A stop is
   * followed by the task's `task.abandoned`.
   *
   * `screen` is the whole pane as read, so the morning can see what it
   * asked. Nothing folds this line: it records what was done, and the
   * `task.abandoned` or `prompt.sent` after it carries the state.
   */
  | (Base & {
      readonly kind: 'pane.screen_acted'
      readonly task: TaskId
      readonly pane: PaneId
      readonly class: ScreenClass
      /** `<harness>/<name>` from the screen table, or `adapter` when the adapter's own reading decided. */
      readonly rule: string
      readonly action: 'keys' | 'resume' | 'stop'
      readonly keys: readonly string[]
      readonly why: string
      readonly screen: string
    })
  | (Base & {
      readonly kind: 'decision.shadowed'
      readonly question: 'blocked-needs-person'
      readonly observation: ShadowDecision['observation']
      readonly primary: ShadowDecision['primary']
      readonly shadow: ShadowDecision['shadow']
    })
  | (Caused & { readonly kind: 'lock.taken'; readonly lock: LockId; readonly task: TaskId })
  | (Caused & { readonly kind: 'lock.released'; readonly lock: LockId; readonly task: TaskId })
  /**
   * Row 34 of the adversarial review of 24 September — **the locks other runs
   * on this machine hold, as this run last read them.** The whole set every
   * time, so the fold replaces rather than accumulates and a release reads as
   * a shorter list.
   *
   * Midnight and noon keep separate logs, so `lock.taken` in one never reached
   * the other, and a noon row locking the GPU started while a midnight row held
   * it. The daemon reads `var/locks/` each tick and appends this when the set
   * differs from the one `state.locks` already carries, and again when a start
   * finds its lock's file taken by another run. `decide` reads the holds as it
   * reads its own, so such a row is refused `lock-held` and the refusal names
   * the run. First written in this change; a log from before it has none, and
   * a run whose log has none behaves exactly as it did.
   */
  | (Base & { readonly kind: 'lock.elsewhere'; readonly holds: readonly LockElsewhere[] })
  | (Base & { readonly kind: 'source.emitted'; readonly event: ExternalEvent })
  | (Base & {
      readonly kind: 'source.failed'
      readonly source: SourceId
      readonly detail: string
    })
  /** A source that had failed read cleanly again, so its next failure is news. */
  | (Base & { readonly kind: 'source.recovered'; readonly source: SourceId })
  | (Base & { readonly kind: 'fault.raised'; readonly fault: Fault })
  | (Base & {
      readonly kind: 'daemon.fault_observed'
      readonly operation: string
      readonly message: string
      readonly code?: string
      readonly task?: TaskId
      /** Possible task panes whose ownership Herdr could not verify. */
      readonly panes?: readonly string[]
    })
  | (Base & {
      readonly kind: 'daemon.fault_recovered'
      readonly operation: string
      readonly task: TaskId
      readonly message: string
    })
  | (Caused & { readonly kind: 'fault.retried'; readonly attempt: FaultAttempt })
  | (Base & {
      readonly kind: 'fault.cleared'
      /**
       * **Why, when the reason is not the condition simply having gone.** Set
       * only by `decide` clearing an `agent-blocked` fault whose task the run
       * has since abandoned, or whose task has since written its sentinel: the
       * dialog is on a pane that no longer exists or belongs to a finished
       * task, so nobody is asked about it, and the line has to say so or the
       * missing escalation reads as a lost one.
       *
       * Absent on every other clear. Lines written before this field carry none,
       * and nothing folds it, so replay is unaffected.
       */
      readonly why?: string
    })
  | (Caused & { readonly kind: 'fault.escalated'; readonly prompt: PromptKind })
  /** §6.4's one inbound path: a file dropped into the control directory. */
  | (Caused & {
      readonly kind: 'control.received'
      readonly path: AbsPath
      readonly what: InboundKind
    })
  | (Caused & {
      readonly kind: 'control.rejected'
      readonly path: AbsPath
      readonly detail: string
    })
  | (Caused & {
      readonly kind: 'control.foreign'
      readonly path: AbsPath
      readonly fileRunId: RunId
      readonly readingRunId: RunId
    })
  /**
   * **A control file gave an instant as a date string, and it was read.**
   *
   * `at` is epoch milliseconds, and on 20 September a `hold-until` arrived with
   * an ISO string instead. Refused, it spent one of the two malformed answers
   * that reach `Stuck` over a value that meant one instant. So the file is
   * accepted, and this line says what was written and what it was read as, one
   * line per value, caused by the file's `control.received`.
   *
   * Lines written before this kind carry none. Nothing folds it, so replay is
   * unaffected.
   */
  | (Caused & {
      readonly kind: 'control.coerced'
      readonly path: AbsPath
      readonly from: string
      readonly to: Instant
    })
  | (Caused & {
      readonly kind: 'recovery.accepted'
      readonly commands: readonly Command[]
      readonly what: string
      /**
       * **The prompt id the answer named**, copied from the file's `answers`:
       * an escalation's `fault.escalated` id, or another ask's kind.
       *
       * Set so the fold can tell a `queue-empty` answer from an escalation's,
       * including when it arrives while a row is still running.
       *
       * `null` when the file named no question. Lines written before this
       * field carry none and fold as `null`: the answer is not read as a
       * `queue-empty` answer.
       */
      readonly answers?: string | null
    })
  | (Caused & { readonly kind: 'recovery.rejected'; readonly detail: string })
  | (Caused & {
      readonly kind: 'recovery.stuck'
      readonly why: string
      readonly needsHim: boolean
    })
  /**
   * **A desk prompt is about to go into a pane.** Written the instant before
   * the harness is handed it, and followed by the `prompt.sent` or
   * `prompt.undelivered` that says how it went.
   *
   * A daemon killed between putting a prompt and logging it left a log that
   * said it had never asked, so the successor asked again — row 36 of the
   * adversarial review of 24 September, reproduced on `queue-empty`. With this
   * line, a `putting` that no outcome follows is a prompt a dead daemon
   * handed over, and the successor's `run.claimed` counts it as an ask that
   * landed: the pane most likely holds it, and a second copy is a second
   * whole-context turn at the desk. A kill before the harness took it loses
   * the question instead, which is the cheaper mistake of the two and the
   * narrower window.
   *
   * `recordAsk` does not count it, so one send is still one ask. Lines
   * written before this kind carry none, and every one of their prompts
   * folds as it always did.
   */
  | (Caused & {
      readonly kind: 'prompt.putting'
      readonly prompt: PromptKind
      readonly to: AgentName
      /**
       * What `prompt.sent` will carry. A daemon that reopens the run settles a
       * leftover intent from this line alone. Nothing folds it.
       */
      readonly slots?: PromptSlots
    })
  | (Caused & {
      readonly kind: 'prompt.sent'
      readonly prompt: PromptKind
      readonly to: AgentName
      /**
       * **What the prompt actually said, slot by slot.**
       *
       * This event carried the kind and the recipient and nothing about the
       * content, so a sentence the run printed was unrecoverable the moment it
       * was printed. At 01:46 on 29 August `feed-queue` went out saying the run
       * had *"$10.50 of window left"* about a window that reset three minutes
       * later, and the whole of `measuring-time-and-room` had to reconstruct
       * that figure out of `run.no_room` events because no line held it.
       *
       * The filled slots and not the rendered text: the text is the template
       * plus these, the template is in the repo, and storing the prose would
       * put a copy of every template in every log. §7 row 19 already refuses to
       * render a missing slot, so what is here is what the reader saw.
       *
       * Lines written before this field carry none. Nothing folds it — it is
       * evidence, not state — so replaying them is unaffected.
       */
      readonly slots: PromptSlots
      /**
       * **How many times the standing desk refused this prompt before it was
       * sent to a helper instead**, absent on a prompt that went where its
       * template says it goes.
       *
       * This is the line that has to answer *why did a helper get the midnight
       * wake* at three in the morning, and it carries all three parts of the
       * answer on its own: `prompt`, this count, and `to` naming the helper.
       * The night of 18 September had to be reconstructed out of adjacent
       * `prompt.undelivered` lines and a clock, which is the reading that cost
       * a dispatch.
       *
       * It is evidence and not state — nothing folds it, `recordAsk` counts
       * the event and reads no other field — so lines written before it
       * replay unchanged. **It is one line per attempt.** Builds before
       * 19 September wrote two `prompt.undelivered` for one send and halved
       * `RESEND_CAP` by accident; a reroute is a different destination for one
       * attempt, never a second record of it.
       */
      readonly reroutedAfter?: number
      /**
       * **The keys of the situational blocks this prompt carried**, in the
       * order sent — `slots` records the figures a prompt said, and this
       * records the rules it said, so neither leaves the prompt without
       * reaching the log. The text is in the config under
       * `prompts.fragments`, for the reason `slots` stores no prose.
       *
       * Absent on a prompt that carried none, which is every line written
       * before this field. Nothing folds it, so replay is unaffected.
       */
      readonly fragments?: readonly string[]
      /**
       * **Nobody saw this prompt land.** The daemon that was putting it died
       * before it logged an outcome, and the one that reopened the run wrote
       * this line for it. It folds as any other send. Absent means the send
       * was seen to succeed.
       */
      readonly assumed?: true
    })
  /**
   * **The recap is about to be published.** Written the instant before the
   * publisher is handed it, and followed by `recap.published` when it answers.
   *
   * `Reporting` publishes whenever `recap` is `null`, so a daemon killed
   * between the publish and its receipt left a successor that published
   * again: a second page, and — through the agent publisher — a second
   * `build-recap` turn at the desk. Row 36 of the adversarial review of 24
   * September. A `publishing` that no receipt follows by the next
   * `run.claimed` is a publish a dead daemon began, and the successor waits
   * out `recapWait` for an answer instead of beginning another.
   *
   * A publish that throws writes no receipt either, but inside one daemon
   * that is a fault the run retries, and it retries by writing this again.
   * Lines written before this kind carry none, and `Reporting` publishes as
   * it always did.
   */
  | (Caused & {
      readonly kind: 'recap.publishing'
      readonly recap: RecapKind
    })
  | (Base & { readonly kind: 'recap.failed'; readonly recap: RecapKind; readonly attempts: number; readonly message: string; readonly code?: string })
  | (Caused & {
      readonly kind: 'recap.published'
      readonly recap: RecapKind
      readonly receipt: Receipt
    })
  /**
   * The report deadline passed without `build-recap` reaching the assistant.
   * `attempts` counts the asks recorded for that prompt, and `lastReason` is
   * the final delivery refusal so a local recap is not mistaken for a complete
   * handoff.
   */
  | (Caused & {
      readonly kind: 'recap.undelivered'
      readonly recap: RecapKind
      readonly attempts: number
      readonly lastReason: string
    })
  | (Caused & { readonly kind: 'decision.opened'; readonly decision: Decision })
  | (Caused & { readonly kind: 'decision.closed'; readonly decision: Decision })
  | (Base & {
      readonly kind: 'calibration.sampled'
      readonly percentSpent: Percent
      readonly dollarsSpent: Dollars
      /**
       * The five-hour reset the window named at this sample, from
       * `RunState.windowReset`, so `calibrateFrom` can drop a pair that spans a
       * roll even when the percent rose across it. `null` when no reading had
       * named a reset. Lines written before this field carry none and fall back
       * to the five-hour gap; nothing else folds it, so replay is unaffected.
       */
      readonly resetAt?: Instant | null
    })
  /**
   * **The rate the run is spending against, as it stands.**
   *
   * *"the token usage limits are currently boosted and can change, so we really
   * need to make sure the system continually calibrates around the current
   * percentage rather than a numerical cost value."*
   *
   * A rate measured last week describes last week's limit. `cost.measured` over
   * 25–30 August gives $9.98 a point against the 99% he read; tonight's 4%
   * after a full resume sweep does not reconcile with that figure at all,
   * because the limits moved underneath it. A carried-over rate reads low, and
   * a rate that reads low lets a night overrun.
   *
   * The samples were already in the log and the fit was derivable from them.
   * What was missing was the answer: a night could only be audited by replaying
   * and refitting it, so nothing in the record said what rate was actually in
   * force. This is that line, appended when the figure moves.
   *
   * **It folds nothing.** `calibration.sampled` is what moves `rate`, and this
   * is read back off the projection afterwards, so the logged rate is the rate
   * the run went on to spend against rather than a second computation of it
   * that could disagree.
   */
  | (Base & {
      readonly kind: 'calibration.fitted'
      readonly dollarsPerPoint: CostPerPoint
      /** §18 — seeded from config, or measured this run, and off how many pairs. */
      readonly basis: string
      readonly samples: number
    })
  /**
   * **A pool's budget reading, from whatever instrument reads it.**
   *
   * For Claude the instrument is the harness's weekly window. For Codex it
   * is `codex_usage.py`. For a seat or a metered pool the reading is the
   * shape itself — there is nothing to read, and the shape says so.
   *
   * Folded into `state.poolReadings[pool]` by `reduce`, and read by
   * `refusalFor` when deciding whether a task bound for this pool may start.
   * A window reading's figure may pass 100 — an account spent past its whole
   * is recorded as read (`PoolBudgetReading`).
   */
  | (Base & {
      readonly kind: 'pool.budget_read'
      readonly pool: string
      readonly reading: PoolBudgetReading
    })
  | (Base & {
      readonly kind: 'codex.account_read'
      readonly account: CodexAccountSnapshot
      /** Present on the first known reading of a different plan in this run. */
      readonly previousPlanType?: string
      /** An account change supersedes outstanding limits for these pools. */
      readonly replaceLimits?: { readonly pools: readonly string[]; readonly until: Instant }
    })
  /**
   * **A window pool that nothing reads, said once a run.**
   *
   * No runner in `taskAgents` names the pool or any pool above it, it is not
   * named for a runner kind, and its budget names no `reader`. So there is no
   * instrument for it, and it gets no `pool.budget_read` at all. It used to be
   * metered by Claude's five-hour figure and week, which is another provider's
   * window; `doctor` now refuses the config instead, and this is the night's
   * own record that it ran with one.
   *
   * A pool with no reading is never over its ceiling, so every row bound for
   * it is admitted. Written the first tick a run meets the pool, and again only
   * after the daemon restarts. **It folds nothing**, so replay is unaffected,
   * and a log written before it carries none.
   */
  | (Base & {
      readonly kind: 'pool.unread'
      readonly pool: string
    })
  /**
   * **The chat pane passed its share of the night's spend.** `share` is its
   * spend over all the spend the daemon read off the status lines this run,
   * from 0 to 1, and `limit` is `chat.spendShare`. From here every desk prompt
   * goes to a helper while the share stays past the limit. Written once per run.
   */
  | (Base & {
      readonly kind: 'desk.share_passed'
      readonly share: number
      readonly limit: number
    })
  /** Audit record for a config change. Regular runs read caps at admission. */
  | (Base & {
      readonly kind: 'pool.cap_changed'
      readonly origin: Origin
      readonly causedBy: EventId
      readonly pool: string
      readonly lane: string | null
      readonly previous: number
      readonly next: number
    })

/**
 * An `Event` before it has an id, distributed over the union.
 *
 * `decide` is pure and cannot mint an `EventId`, so it emits drafts and the
 * daemon stamps and appends them. Declared here beside `Event` so the two
 * cannot drift: a member added above is a draft below with no further work.
 */
type WithoutId<E> = E extends unknown ? Omit<E, 'id'> : never

export type EventDraft = WithoutId<Event>

/**
 * Exhaustive by construction, the same shape as `RECOVERY` in `fault.ts`: a
 * member added to `Event` and not listed here is a build error, rather than a
 * line `replayLines` silently refuses.
 */
const KNOWN_KINDS: Readonly<Record<Event['kind'], true>> = {
  'run.claimed': true,
  'run.started': true,
  'run.overran': true,
  'run.stopped': true,
  'run.grounded': true,
  'run.ungrounded': true,
  'run.until_set': true,
  'run.ended': true,
  'phase.entered': true,
  'run.held': true,
  'queue.loaded': true,
  'queue.edited': true,
  'queue.rowRefused': true,
  'queue.fileRefused': true,
  'queue.fileRead': true,
  'queue.editIgnored': true,
  'task.started': true,
  'task.starting': true,
  'task.start_pane': true,
  'task.start_attempt_failed': true,
  'task.start_failed': true,
  'task.adopted': true,
  'task.pane_wait': true,
  'task.nudged': true,
  'task.background_seen': true,
  'task.limited': true,
  'task.limit_requeued': true,
  'task.limit_lifted': true,
  'task.abandoned': true,
  'progress.seen': true,
  'stall.seen': true,
  'task.wrap_up_asked': true,
  'task.supervision_resumed': true,
  'task.status_asked': true,
  'task.status_answered': true,
  'task.approach_asked': true,
  'task.stepped_up': true,
  'task.stuck': true,
  'task.skipped': true,
  'task.held': true,
  'task.unheld': true,
  'runner.skipped': true,
  'runner.waited': true,
  'runner.waits_observed': true,
  'runner.fell': true,
  'runner.probed': true,
  'run.no_room': true,
  'run.nothing_fits': true,
  'sentinel.seen': true,
  'signal.seen': true,
  'window.read': true,
  'usage.read': true,
  'week.read': true,
  'week.day_over': true,
  'week.read_rejected': true,
  'desk.share_passed': true,
  'week.reissued': true,
  'week.reset_moved': true,
  'week.override_set': true,
  'week.override_expired': true,
  'window.stale_ignored': true,
  'agent.resolved': true,
  'routing.resolved': true,
  'agent.started': true,
  'agent.retired': true,
  'workspace.closed': true,
  'workspace.kept': true,
  'workspace.settled': true,
  'machine.slept': true,
  'disk.full': true,
  'disk.recovered': true,
  'commit.unsigned': true,
  'chat.recovery': true,
  'prompt.undelivered': true,
  'prompt.draft_unrestored': true,
  'cost.measured': true,
  'block.ignored': true,
  'block.held': true,
  'pane.resumed_after_limit': true,
  'pane.screen_acted': true,
  'decision.shadowed': true,
  'lock.taken': true,
  'lock.released': true,
  'lock.elsewhere': true,
  'source.emitted': true,
  'source.failed': true,
  'source.recovered': true,
  'fault.raised': true,
  'daemon.fault_observed': true,
  'daemon.fault_recovered': true,
  'fault.retried': true,
  'fault.cleared': true,
  'fault.escalated': true,
  'control.received': true,
  'control.rejected': true,
  'control.foreign': true,
  'control.coerced': true,
  'recovery.accepted': true,
  'recovery.rejected': true,
  'recovery.stuck': true,
  'prompt.putting': true,
  'prompt.sent': true,
  'recap.publishing': true,
  'recap.failed': true,
  'recap.published': true,
  'recap.undelivered': true,
  'decision.opened': true,
  'decision.closed': true,
  'calibration.sampled': true,
  'calibration.fitted': true,
  'pool.budget_read': true,
  'codex.account_read': true,
  'pool.unread': true,
  'pool.cap_changed': true,
}

export function isEventKind(kind: string): kind is Event['kind'] {
  return Object.hasOwn(KNOWN_KINDS, kind)
}

/* ----------------------------------------------- the fold, re-exported -- */

/**
 * The fold itself is in `reduce.ts`; this is only the door to it, kept here so
 * nothing that folds a log changes an import. The union, the state shape and
 * the fold over them are three things to read, and only the third moves when a
 * member's projection does.
 */
export { EMPTY_RUN_STATE, reduce }

/* ------------------------------------------------------------- replay -- */

export function replay(events: readonly Event[], seed: RunState): RunState {
  return events.reduce(reduce, seed)
}

/**
 * §9 — **a truncated final line is expected, not corruption.** Replay drops it
 * and records that it did. A malformed line anywhere else is a real error and
 * throws, because a hole in the middle of a log is not a crash mid-write.
 *
 * A blank line is neither: it is the trailing newline every JSONL file ends
 * with, and skipping it is not a dropped tail.
 */
export function replayLines(lines: readonly string[], seed: RunState): RunState {
  const events: Event[] = []
  let droppedTail = false
  // Found once: asking per line whether only blank lines follow made replay quadratic in the log's length.
  const lastFilled = lines.findLastIndex((line) => line.trim() !== '')

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue

    const last = i === lastFilled
    const parsed = parseLine(line)

    if (parsed === null) {
      if (last) {
        droppedTail = true
        break
      }
      throw MalformedLogLine.unparseable(i + 1)
    }

    events.push(asEvent(parsed, i + 1))
  }

  return { ...replay(events, seed), droppedTail }
}

/**
 * `replayLines` for a view that must not fail on one bad line: it skips each line `replayLines`
 * would refuse, `readable` refuses or no fold can take, and counts them. A torn final line is not
 * counted. A daemon never decides from this.
 */
export function replayReadableLines(lines: readonly string[], seed: RunState,
  readable: (event: Event) => boolean = () => true): { readonly state: RunState; readonly damaged: number } {
  const lastFilled = lines.findLastIndex((line) => line.trim() !== '')
  let state = seed
  let damaged = 0
  let droppedTail = false
  lines.forEach((line, i) => {
    if (line.trim() === '') return
    const parsed = parseLine(line)
    if (parsed === null && i === lastFilled) {
      droppedTail = true
      return
    }
    try {
      const event = asEvent(parsed, i + 1)
      if (readable(event)) state = reduce(state, event)
      else damaged += 1
    } catch {
      damaged += 1
    }
  })
  return { state: { ...state, droppedTail }, damaged }
}

function parseLine(line: string): unknown {
  try {
    const value: unknown = JSON.parse(line)
    return value
  } catch {
    return null
  }
}

function asEvent(value: unknown, line: number): Event {
  if (typeof value !== 'object' || value === null) throw MalformedLogLine.notAnObject(line)
  if (!('kind' in value)) throw MalformedLogLine.noKind(line)

  const kind: unknown = value.kind
  if (typeof kind !== 'string' || !isEventKind(kind)) {
    throw MalformedLogLine.unknownKind(line, typeof kind === 'string' ? kind : typeof kind)
  }

  /**
   * The tag is checked against `KNOWN_KINDS`; the payload is not. A type guard
   * cannot express *"this object's fields match the member its tag names"*
   * without a runtime schema for every member, and the schema work is M1-17.
   * The assertion is made here, once, at the boundary where JSON enters.
   */
  return value as unknown as Event
}

/* --------------------------------------------------------- projections -- */

export const lastSignalOf = (state: RunState, task: TaskId): Signal | null =>
  latestSignal(state.signals.find((s) => s.task === task)?.signals ?? [])

/**
 * What a task has spent, and the `unmeasured` value when nothing measured it.
 *
 * M6-09 — one lookup, beside the projection it reads. `decide` needs it curried
 * because `remainingCommitment` takes a getter; `recap` and the daemon take it
 * straight. All three used to write the `find` and the default out again, and
 * two of them disagreed about what the default said.
 */
export const spendFor = (state: RunState, task: TaskId): Spend =>
  state.spend.find((s) => s.task === task)?.spend ?? NOTHING_MEASURED

/**
 * **What this run has been measured to have spent — and `null` unless every
 * task it started has an exact dollar measurement.**
 *
 * §5.8's rule applied to a sum. *"`unmeasured` is a value, never a zero"* is
 * about one task; a total that adds the measured ones and skips the rest makes
 * the same mistake one level up, and it is harder to see because the answer is
 * a plausible number rather than a nothing.
 *
 * It matters here because of what reads it. Calibration pairs this against the
 * window figure, and the window is the whole account's — so a total missing
 * three costed-nothing agents fits dollars-per-point far too low, and a rate
 * too low is a headroom too small and a night that refuses its own work. That
 * is the 23 August failure this build exists to prevent, arrived at by
 * arithmetic instead of by a stale pane.
 *
 * A run that has started nothing has measured nothing, which is `null` and not
 * a zero for the same reason.
 *
 * **A task on a runner with no dollar reading is left out, not counted as
 * unknown.** Codex spends its own window and none of the Claude one, so the
 * pair this total makes with the Claude figure is the same with it or without
 * it. Read as unknown, one Codex task turned calibration off for the rest of
 * the run. A run whose every task was such a runner's has measured no Claude
 * spend at all, which is `null` again.
 */
export function measuredTotal(state: RunState): Dollars | null {
  let total = 0
  let counted = 0
  for (const task of state.started) {
    const spend = spendFor(state, task)
    if (spend.kind === 'unmeasured' && spend.runner !== undefined) continue
    if (spend.kind === 'measured' && spend.from === 'pane' && spend.lowerBound) return null
    const measured = measuredDollars(spend)
    if (measured === null) return null
    total += measured
    counted += 1
  }
  return counted === 0 ? null : dollars(total)
}

/** See `RunState.fileQueue` — absent reads as the queue the diff always used. */
export const fileQueueOf = (state: RunState): readonly Task[] => state.fileQueue ?? state.queue

/**
 * §5.5's projection. Derived, never stored — the queue is a view of the log
 * like everything else, so adding to it is an append and reading it is this.
 *
 * The verdict on a resolved task comes from `completionOf`, so the rule that a
 * sentinel outranks run state is stated once and read here rather than
 * re-derived.
 */
export function queueView(state: RunState): readonly QueuedTask[] {
  return state.queue.map((task): QueuedTask => {
    const sentinel = state.sentinels.find((s) => s.task === task.id)
    if (sentinel !== undefined) {
      return {
        kind: 'resolved',
        task,
        completion: completionOf(task.id, state.sentinels, state, sentinel.seenAt),
      }
    }

    const running = state.running.find((r) => r.task.id === task.id)
    if (running !== undefined) {
      return { kind: 'running', task, pane: running.pane, since: running.since }
    }

    const gone = state.abandoned.find((a) => a.task === task.id)
    if (gone !== undefined) {
      /**
       * `RunState.abandoned` has no seat for the `lastSignal` that
       * `Completion.abandoned` requires, so it is recovered from the signals
       * the run recorded. A run that recorded none knows only that the task
       * went working, at the instant it was abandoned.
       */
      const lastSignal = lastSignalOf(state, task.id) ?? {
        kind: 'went-working' as const,
        at: gone.at,
      }
      return {
        kind: 'resolved',
        task,
        completion: { kind: 'abandoned', at: gone.at, why: gone.why, lastSignal },
      }
    }

    return { kind: 'pending', task }
  })
}

/**
 * §5.8 — *"a projection over the log, like everything else. Pure."* The fitting
 * arithmetic lives in `calibrateFrom`; this only says which events are samples,
 * because `calibrate.ts` may not know that events exist.
 */
export function calibrate(events: readonly Event[], seed: CostPerPoint): Calibration {
  const samples: CalibrationSample[] = []
  for (const e of events) {
    if (e.kind !== 'calibration.sampled') continue
    samples.push({
      at: e.at,
      percentSpent: e.percentSpent,
      dollarsSpent: e.dollarsSpent,
      ...(e.resetAt === undefined ? {} : { resetAt: e.resetAt }),
    })
  }
  return calibrateFrom(samples, seed)
}
