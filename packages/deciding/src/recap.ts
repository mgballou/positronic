/**
 * §5.4 — reports return data, never prose to be re-parsed.
 *
 * *Kills `need_count`'s zero.* On 23 August a counter reported zero open
 * decisions over twelve, because the count was recovered by grepping the prose
 * it had been printed into. Nothing downstream may recover a number by reading
 * a rendering: the core returns `RecapData`, the renderer is a pure function of
 * it, and the validator checks the data (§13).
 */

import type { AbandonReason, Completion, ProducedArtifact } from './completion.js'
import type { Spend } from './calibrate.js'
import type { Decision, PushReport, RoutingProjection, Stop } from './event.js'
import type { Fault } from './fault.js'
import { isCodexEffortHold } from './codex-effort.js'
import { isMissingFolderHold } from './missing-folder.js'
import type { Instant, TaskId } from './primitives.js'
import { addTo } from './primitives.js'
import { projectBudget } from './lane-budget.js'
import type { BudgetProjection, IntegrationLaneBudget, LaneBudgetReading } from './lane-budget.js'
import { readModelForRecap } from './read-model.js'

export type TaskReport = {
  readonly task: TaskId
  readonly completion: Completion
  readonly spend: Spend
  readonly spendLine?: string
}

const minimumDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', useGrouping: false, roundingMode: 'floor' })

function spendLine(spend: Spend): string {
  let total: string
  if (spend.kind === 'unmeasured') total = `Unmeasured — ${spend.why}`
  else if (spend.from === 'pane' && spend.lowerBound) total = `at least ${minimumDollars.format(spend.dollars)}`
  else total = `$${spend.dollars.toFixed(2)} total`
  const details = (spend.models ?? []).map(row => {
    const figures = []
    if (row.dollars !== undefined) figures.push(`$${row.dollars.toFixed(2)}`)
    if (row.inputTokens !== undefined) figures.push(`${row.inputTokens} input tokens`)
    if (row.outputTokens !== undefined) figures.push(`${row.outputTokens} output tokens`)
    if (row.cacheReadTokens !== undefined) figures.push(`${row.cacheReadTokens} cache read tokens`)
    if (row.cacheWriteTokens !== undefined) figures.push(`${row.cacheWriteTokens} cache write tokens`)
    return `${row.model ?? 'total'} ${figures.join(' ')}`
  })
  return details.length === 0 ? total : `${total} (${details.join(', ')})`
}

export type Defect = {
  readonly what: string
  readonly at: Instant
  readonly fault: Fault
}

/**
 * §7 row 32 — *"recorded, surfaced in the recap"*. Both halves, finally: the
 * `agent.resolved` event is the record and this is the surface. M4-08 measured
 * a night that resolved the ambiguity correctly and could not tell him it had.
 */
export type Ambiguity = {
  readonly name: string
  readonly chose: string
  readonly alsoNamed: readonly string[]
  readonly at: Instant
}

/**
 * F-14, §7 row 23 — *"uncommitted work at cleanup is kept and reported, never
 * discarded."* Keeping it was already true because nothing deleted anything.
 * This is the reporting half.
 */
export type Settled = {
  readonly dirty: readonly string[]
  readonly push: PushReport
  readonly at: Instant
}

/**
 * F-16 — what the run tried to say and could not.
 *
 * M4-03: nine minutes of a dead socket produced zero delivered prompts and zero
 * record of the attempt, so the morning after a dead seam read exactly like a
 * morning with nothing to report. This is what makes those two different.
 */
export type Undelivered = {
  readonly prompt: string
  readonly to: string
  readonly why: string
  readonly at: Instant
}

/** §5.4 names `Seed` and `CarriedItem` and lists no fields. This is the least it can be. */
export type Seed = { readonly what: string }
export type CarriedItem = { readonly what: string }

/**
 * A queue row the reader would not hand on, and why.
 *
 * `queue.rowRefused` has been in the log since the 33-character agent name of
 * 29 August, and in the recap since never — so the one person who could fix the
 * row read a night that simply had less work in it than he queued. A row is
 * refused at load for a name herdr will not take, for naming no `cwd`, for a
 * `cwd` that names another repository than its lock or project does, or for a
 * role with no model (`queueRowLoadWhy`). A `cwd` that is not on disk is not
 * refused: the daemon holds the row as `missing-folder`.
 */
export type RefusedRow = {
  readonly row: string
  readonly why: string
}

export type RecapData = {
  readonly counts: {
    readonly finished: number
    readonly queued: number
    readonly needsHim: number
  }
  readonly ran: readonly TaskReport[]
  readonly broke: readonly Defect[]
  readonly waiting: readonly Decision[]
  readonly seeds: readonly Seed[]
  readonly carried: readonly CarriedItem[]
  readonly ambiguities: readonly Ambiguity[]
  /** Rows the queue reader would not hand on. The rest of the queue still ran. */
  readonly refusedRows: readonly RefusedRow[]
  /** `null` when the run has not reached cleanup, which is not the same as clean. */
  readonly settled: Settled | null
  readonly undelivered: readonly Undelivered[]
  /**
   * **F-47 — what was still running when the recap was written.**
   *
   * His rule, 25 August: *"for an 8 am recap, the cutoff has to come and then
   * the recap is written against what is finished and has a listing of what
   * will complete. recap does not need to be updated down the line."*
   *
   * §6.5 already says the deadline governs what may start and never what must
   * finish, so a night that stops asking at 08:00 still has work in flight.
   * Reporting it as absent would be a lie, and holding the recap until it
   * landed would trade a report he can read at breakfast for one that arrives
   * whenever the last agent happens to stop.
   *
   * So the recap names them, with when each is budgeted to finish, and is
   * written once. **It is not updated afterwards** — a recap is what was true
   * when the cutoff came.
   */
  readonly stillGoing: readonly StillGoing[]
  /**
   * **Who ended this run on purpose, and when. `null` on a run nobody stopped.**
   *
   * Every other field here answers *what happened*. This one answers *why it
   * stopped happening*, and it is the only answer a reader cannot work out from
   * the rest of the page: a stopped night and a night that ran out of work look
   * identical in the counts, in `Ran` and in `Still going`. On 6 September the
   * lever that ended a run was `launchctl bootout`, which wrote no recap at
   * all, so the morning after had nothing to read either way.
   */
  readonly stopped: Stop | null
  /** Decision 63 — what the run claimed, what wrote a sentinel, and whether that is all of it. */
  readonly facts: RecapFacts
  /** Each declared artifact as one task-scoped link, reconstructed from sentinel events. */
  readonly artifactLinks?: readonly ArtifactLink[]
  /** Configured integration lane budgets, absent when the run has no lanes. */
  readonly laneBudgetProjection?: readonly RecapLaneBudgetProjection[]
  /** Routed work kind, family, effort, and source in event-log order. */
  readonly routing?: readonly RoutingProjection[]
  /**
   * One line when the chat pane passed its share of the night's spend
   * (`desk.share_passed`), naming the share and the limit. Absent otherwise.
   */
  readonly chatShare?: string
}

const percentOf = (share: number): string => `${String(Math.round(share * 100))}%`

/** The recap's line for a chat pane past its share of the night's spend. */
export const chatShareLine = (passed: { readonly share: number; readonly limit: number; readonly at: number }): string =>
  `The chat pane took ${percentOf(passed.share)} of the night's spend, past its ${percentOf(passed.limit)} share ` +
  `(chat.spendShare). From ${new Date(passed.at).toISOString()}, desk prompts went to helpers while it stayed past it.`

export type RecapLaneBudgetProjection = {
  readonly lane: string
  readonly billingKind: IntegrationLaneBudget['billingKind']
  /** Current spend in the budget unit, or null when the projection has no reading. */
  readonly spent: number | null
  readonly whole: number
  readonly unit: string
  readonly timeline: {
    readonly startsAt: Instant
    readonly resetsAt: Instant
    readonly daysLeft: number
  }
  readonly forecast: BudgetProjection
}

export type ArtifactLink = {
  readonly task: TaskId
  readonly kind: ProducedArtifact['kind']
  readonly title: string
  readonly path: string
  readonly href: string
}

/**
 * **Decision 63 — `expectedNames.every(presentNames)`.**
 *
 * A recap could say what finished and could not say whether *everything* the
 * run claimed finished. Those are different questions and only the second one
 * answers *is this night done*. The night of the 25th ended with a recap that
 * listed four results and never said a fifth task had been claimed and had
 * written nothing, because no field held the comparison.
 *
 * `expected` is what the run claimed; `present` is the sentinels seen, which is
 * §5.2's only evidence a task finished; `complete` is the one against the
 * other. Nothing here is derived from a rendering (§5.4).
 *
 * **The task that never writes a sentinel.** Abandoned, out of budget, its pane
 * closed — in every one of those `every()` is never true and the run is never
 * over, so the contract that should say *the noon run is definitively finished*
 * could not fire on any night that went wrong. The old lane had the escape
 * hatch: `scripts/waitfor.py` exited 0 when every sentinel arrived and **1
 * naming which did not**. `dropped` is that exit code as data — a name the run
 * itself closed without a sentinel, and why.
 *
 * **The name stays in `expected`.** Removing it would make `every()` true by
 * shrinking the denominator, and a night that claimed two tasks and abandoned
 * one would report *1 of 1 wrote a sentinel* — the exact lie Decision 63 exists
 * to kill. So `complete` is *every expected name is present or dropped* — the
 * run is over — and `clean` is *complete and nothing dropped* — every task it
 * claimed asserted it was finished. Asserted, not succeeded: a sentinel says *I
 * am done* and its `outcome` is where the task says how it went.
 */
export type RecapFacts = {
  readonly expected: readonly TaskId[]
  /** Each sentinel, with what the task said about itself, so nothing re-reads the disk. */
  readonly present: readonly Landed[]
  /** Each expected name the run closed without a sentinel, distinguished by why. */
  readonly dropped: readonly Dropped[]
  /** Every expected name is present or dropped. The run is over. */
  /** Owed, never started, nothing to show. Not complete, and never silent. */
  readonly unstarted: readonly TaskId[]
  /**
   * **The unstarted names held at claim, and why each was held.** A held row
   * never starts, so it is in `unstarted` too, and the recap blamed it on room,
   * time or a precondition until the 26 September stack review. Set only when
   * there is one; absent reads as none.
   */
  readonly held?: readonly { readonly task: TaskId; readonly why: string }[]
  /** Commits the run completed unsigned after the signing agent timed out. */
  readonly unsignedCommits?: readonly { readonly task: TaskId; readonly message: string; readonly at: Instant }[]
  readonly complete: boolean
}

/**
 * What a task that wrote a sentinel said about itself.
 *
 * Both fields are already read into `Completion` off `SentinelRecord`, and the
 * recap quotes both — before this they were on `RecapData.ran` only, so the
 * assistant answering `build-recap` opened every sentinel file again to write
 * two sentences it had already been handed.
 */
export type Landed = {
  readonly task: TaskId
  readonly outcome: string
  readonly next: string | null
  /**
   * **Finished outside this run** — its sentinel landed while the run held the
   * row and had never started it, so somebody else did the work. Set only when
   * true, and absent otherwise; nothing but the recap's own line reads it.
   *
   * A run used to have no such rows: a sentinel for a task it had not started
   * was archived as some earlier night's. `2026-08-29-noon` is why it has them
   * now, and the recap saying *4 of 4 wrote a sentinel* over two rows he
   * finished by hand would claim work the run did not do.
   */
  readonly elsewhere?: true
  /** The task ended on an adopted `blocked` record: it stopped, and the run went on. Set only when true. */
  readonly blocked?: true
}

/**
 * A name the run closed without a sentinel. `why` is `RunState.abandoned`'s own
 * reason, carried through rather than flattened, because *out of budget* and
 * *the pane closed* want different things done in the morning.
 */
export type Dropped = {
  readonly task: TaskId
  readonly why: AbandonReason
  readonly at: Instant
}

/**
 * The facts, off run state.
 *
 * **`expected` is what the run owed, not what it started.** It read
 * `state.started` until F-56, on the argument that *a task nothing ever claimed
 * is queued work, not a missing result*. That argument is defensible and it is
 * not the specification: his words, 25 August, are *"all the sentinels defined
 * as needed by what is in the queue at the beginning of the noon run"*. The two
 * disagree in one case and it is the case that matters — a queued task that
 * never starts made the run report *9 of 9 wrote a sentinel* while three tasks
 * had never run.
 *
 * Two concepts of the same thing in two files, with nothing checking they
 * agree. `test/recap.test.ts` covers this contract.
 */
function recapFactsFrom(model: ReturnType<typeof readModelForRecap>): RecapFacts {
  const expected = [...model.facts.owed]
  const present: readonly Landed[] = model.facts.sentinels.map((s) => ({
    task: s.task,
    outcome: s.outcome ?? '',
    next: s.next ?? null,
    ...(s.started ? {} : { elsewhere: true as const }),
    ...(s.blocked ? { blocked: true as const } : {}),
  }))
  const dropped: readonly Dropped[] = model.facts.abandoned
    .filter((a) => expected.includes(a.task) && !present.some((p) => p.task === a.task))
    .map((a) => ({ task: a.task, why: a.why, at: a.at }))

  /**
   * Owed, never started, and with nothing to show for it. Its own category
   * because it is its own morning: a dropped task ran and failed, and this one
   * never ran at all, which is a queue or a headroom problem rather than an
   * agent problem.
   */
  const unstarted: readonly TaskId[] = expected.filter(
    (t) =>
      !model.facts.started.includes(t) &&
      !present.some((p) => p.task === t) &&
      !dropped.some((d) => d.task === t),
  )
  const held = model.facts.heldRows
    .filter((h) => unstarted.includes(h.task))
    .map((h) => ({ task: h.task, why: h.why }))

  return {
    expected,
    present,
    dropped,
    unstarted,
    ...(held.length === 0 ? {} : { held }),
    ...(model.facts.unsignedCommits.length === 0 ? {} : { unsignedCommits: model.facts.unsignedCommits }),
    complete: isComplete(expected, present, dropped),
  }
}

export function recapFactsFor(run: Parameters<typeof readModelForRecap>[0]): RecapFacts {
  return recapFactsFrom(readModelForRecap(run))
}

/** The recap line for the exceptional unsigned commits, if any. */
export function unsignedCommitLine(facts: RecapFacts): string | null {
  const commits = facts.unsignedCommits ?? []
  if (commits.length === 0) return null
  return `These commits were made without signatures after the signing agent timed out:\n\n${commits
    .map((commit) => `  - ${String(commit.task)} — ${commit.message}`)
    .join('\n')}`
}

/**
 * **The one completion test**, in his words and only his: *"just having what is
 * essentially an array of sentinel names, and when `expectedNames.every(
 * presentNames)` is true, the run is finished."*
 *
 * A dropped name counts because the run itself closed it and said why —
 * without that escape `every()` is never true on a night that went wrong, and
 * the run waits for ever. **An unstarted name does not count.** Work that never
 * ran is not work that finished, and a run holding unstarted names is out of
 * room or out of time rather than done. The ordinary endings still stop it;
 * this is the test for stopping *early*, which is the wake he asked for.
 */
function isComplete(
  expected: readonly TaskId[],
  present: readonly Landed[],
  dropped: readonly Dropped[],
): boolean {
  return expected.every(
    (t) => present.some((p) => p.task === t) || dropped.some((d) => d.task === t),
  )
}

/**
 * A run that claimed nothing. Six test fixtures wrote this literal out by hand
 * and every field added to `RecapFacts` broke all six; the empty value belongs
 * beside the type, the way `NO_EXTRAS` already does.
 */
export const NO_FACTS: RecapFacts = {
  expected: [],
  present: [],
  dropped: [],
  unstarted: [],
  complete: true,
}

/** What wrote a sentinel, by name. */
export const presentNames = (facts: RecapFacts): readonly TaskId[] =>
  facts.present.map((p) => p.task)

/** What has no sentinel, in the order the run claimed it — dropped and still outstanding alike. */
export const missingFrom = (facts: RecapFacts): readonly TaskId[] =>
  facts.expected.filter((t) => !facts.present.some((p) => p.task === t))

/**
 * **A run with anything dropped is not a clean run**, and that is the sentence
 * a person acts on. `complete` says the run is over; this says it is over and
 * every task it claimed asserted it was finished.
 */
export const isClean = (facts: RecapFacts): boolean =>
  facts.complete && facts.dropped.length === 0 && facts.unstarted.length === 0

/** Everyday English for a machine reason, because the prompt is read by a person. */
export const ABANDON_WHY: Readonly<Record<AbandonReason, string>> = {
  'no-signal-past-backstop': 'went quiet past its backstop',
  'pane-closed': 'its pane closed',
  'agent-crashed': 'the agent crashed',
  'prompt-never-landed': 'the prompt never landed',
  deadline: 'still running 30 minutes after the lane deadline',
  'budget-exceeded': 'it ran past its budget',
  /**
   * F-51 added this reason so Settling can close a task whose sentinel is
   * already in, and this map was written in a different pull request on the
   * same afternoon. Neither was wrong; they were merged without a typecheck
   * between them, and `pnpm test` does not typecheck.
   *
   * It reads as an oddity on a recap because it IS one: the task finished and
   * the run had to close its row by hand rather than on the ordinary reading.
   */
  'already-finished': 'it had already written its sentinel',
  'quiet-after-nudge': 'it went quiet, was nudged, and stayed quiet',
  'start-failed': 'the agent could not be started after three attempts',
}

/**
 * The `finished` slot on `build-recap`: the count, then what each task said.
 *
 * It is written here rather than in the daemon because §5.4 puts the renderer
 * beside the data as a pure function of it — the count and the names come from
 * one place, so they cannot disagree.
 */
export function finishedLine(facts: RecapFacts): string {
  const missing = missingFrom(facts)
  const landed = facts.expected.length - missing.length
  const count = `${landed} of ${facts.expected.length} tasks wrote a sentinel`
  const head =
    missing.length === 0
      ? `${count}.`
      : `${count}. Nothing landed from ${missing.map(String).join(', ')}.`

  const said = facts.present.map((p) => {
    /** The outcome is an agent's own prose and may or may not end in a stop. */
    const outcome = /[.!?]$/.test(p.outcome.trim()) ? p.outcome.trim() : `${p.outcome.trim()}.`
    const next = p.next === null || p.next === '' ? 'Next: nothing.' : `Next: ${p.next}`
    const who =
      (p.elsewhere === true ? 'finished outside this run, and never started by it. ' : '') +
      (p.blocked === true ? 'blocked, and the run went on without it. ' : '')
    return `  - ${String(p.task)} — ${who}${outcome} ${next}`
  })

  return said.length === 0 ? head : `${head}\n\n${said.join('\n')}`
}

const effortHeldLine = (held: readonly { readonly task: TaskId; readonly why: string }[]): string =>
  'These never started, because Codex does not take the reasoning effort each names:\n\n' +
  held.map((h) => `  - ${String(h.task)} — ${h.why}`).join('\n') +
  '\n\nNaming a level the model takes starts the row on the next tick of a live run. ' +
  'They are still work and they are still owed.'

/**
 * The `missing` slot: what the run closed without a sentinel, and why, one name
 * at a time. Lumping them would hide the difference between a night that ran
 * out of money and one whose pane died, which are not the same morning.
 */
export function missingLine(facts: RecapFacts): string {
  const parts: string[] = []

  if (facts.dropped.length > 0) {
    parts.push(
      'The run gave up on these without a sentinel, so nothing ever said they were ' +
        'finished:\n\n' +
        facts.dropped.map((d) => `  - ${String(d.task)} — ${ABANDON_WHY[d.why]}`).join('\n') +
        '\n\nA sentinel is a task asserting it is done, not a task succeeding — a run ' +
        'with none from a name never heard that assertion at all.',
    )
  }

  /**
   * **F-56 — work that never ran is not work that finished.**
   *
   * A queued task that never started was invisible: `expected` was built from
   * what the run started, so a run could report *9 of 9 wrote a sentinel* with
   * three tasks that never ran. Naming them here is the whole point of the
   * category — the morning question is a queue or a headroom one, not an agent
   * one, and it is a different question from a task that ran and was given up
   * on.
   */
  const held = facts.held ?? []
  const unheld = facts.unstarted.filter((t) => !held.some((h) => h.task === t))
  if (unheld.length > 0) {
    parts.push(
      'These were queued and never started at all, so there is nothing to report ' +
        'about them and nothing went wrong with them:\n\n' +
        unheld.map((t) => `  - ${String(t)}`).join('\n') +
        '\n\nThe run ran out of room, out of time, or out of a precondition. They are ' +
        'still work and they are still owed.',
    )
  }

  /** A held row never started either, and the reason is the hold, not room or time. */
  const heldForDisk = held.filter((h) => h.why.startsWith('disk-'))
  const heldForPaths = held.filter((h) => h.why.startsWith('paths-'))
  const heldForFolder = held.filter((h) => isMissingFolderHold(h.why))
  const heldForEffort = held.filter((h) => isCodexEffortHold(h.why))
  const heldAtClaim = held.filter((h) => !h.why.startsWith('disk-') && !h.why.startsWith('paths-') && !isMissingFolderHold(h.why) && !isCodexEffortHold(h.why))
  if (heldAtClaim.length > 0) {
    parts.push(
      'These were held at claim and never started, because their runner would have ' +
        'opened into a directory it does not trust:\n\n' +
        heldAtClaim.map((h) => `  - ${String(h.task)} — ${h.why}`).join('\n') +
        '\n\nTrusting the directory starts the row on the next tick of a live run. They ' +
        'are still work and they are still owed.',
    )
  }
  if (heldForEffort.length > 0) parts.push(effortHeldLine(heldForEffort))
  if (heldForFolder.length > 0) {
    parts.push(
      'These never started, because the folder each names did not exist whenever the run ' +
        'looked:\n\n' +
        heldForFolder.map((h) => `  - ${String(h.task)} — ${h.why}`).join('\n') +
        '\n\nMaking the folder starts the row on the next tick of a live run. They are still ' +
        'work and they are still owed.',
    )
  }
  if (heldForDisk.length > 0) {
    parts.push(
      'These declared a large output and never started, because free disk space was ' +
        'under the floor (or could not be read) whenever the run looked:\n\n' +
        heldForDisk.map((h) => `  - ${String(h.task)} — ${h.why}`).join('\n') +
        '\n\nFreeing space starts the row on the next tick of a live run. They are still ' +
        'work and they are still owed.',
    )
  }
  if (heldForPaths.length > 0) {
    parts.push(
      'These list the paths they write and never started, because the engine held them ' +
        'whenever the run looked. An overlap with another row or an open pull request lifts when ' +
        'that pull request merges or closes (a failed check or a stale base does not lift it); an ' +
        'unreadable pull request list lifts when GitHub answers; a row with no cwd lifts when it ' +
        'is amended:\n\n' +
        heldForPaths.map((h) => `  - ${String(h.task)} — ${h.why}`).join('\n') +
        '\n\nThe row starts on the next tick of a live run once its hold lifts. They are still ' +
        'work and they are still owed.',
    )
  }

  if (parts.length === 0) {
    return facts.complete
      ? 'Every task the run claimed wrote a sentinel. This was a clean run.'
      : 'Nothing was given up on, and the run is not over — see what is still going.'
  }

  return 'This is not a clean run. ' + parts.join('\n\n')
}

/** §5.2 — `by` is `since + minutes`, the backstop rather than a prediction. */
export type StillGoing = {
  readonly task: TaskId
  readonly since: Instant
  readonly by: Instant
}

/**
 * Seeds and carried items are the agent repo's files, not the run's. The core
 * declares that a recap has them and the shell supplies them through
 * `Workspace` — the same split as the ceiling (M1-03) and the tick interval
 * (M1-14), and the same rule as §12.6: the core declares, the agent repo holds.
 */
export type RecapExtras = {
  readonly seeds: readonly Seed[]
  readonly carried: readonly CarriedItem[]
  /**
   * **F-48 — the open decisions the agent repo is holding, which the run never
   * saw.**
   *
   * `state.openDecisions` only ever holds what *this* run opened. A decision
   * filed three nights ago is open, is his to answer, and is invisible here —
   * so a recap counted its own run and said nobody needed him over four open
   * numbers. That is decision 43 in a new house: the first time, a counter
   * grepped a heading that had been renamed and the count fell to zero over ten
   * open decisions. Nothing was renamed this time. The reader was simply never
   * written, which is worse, because there was no broken thing to notice.
   *
   * So the standing list arrives the same way seeds and carried do — the core
   * declares that a recap has it, the agent repo holds the file, and the shell
   * reads it (§12.6).
   */
  readonly decisions: readonly Decision[]
} & (
  | {
      readonly laneBudgets?: undefined
      readonly now?: Instant
    }
  | {
      readonly laneBudgets: readonly {
        readonly budget: IntegrationLaneBudget
        readonly readings: readonly LaneBudgetReading[]
      }[]
      readonly now: Instant
    }
)

const NO_EXTRAS: RecapExtras = { seeds: [], carried: [], decisions: [] }

/**
 * The run's own open decisions and the repo's standing ones are one list, by
 * id, lowest first. A number the run opened and the file also carries is one
 * decision and is counted once.
 */
function waitingFor(openDecisions: readonly Decision[], extras: RecapExtras): readonly Decision[] {
  const byId = new Map<number, Decision>()
  for (const d of [...openDecisions, ...extras.decisions]) {
    if (!byId.has(d.id)) byId.set(d.id, d)
  }
  return [...byId.values()].sort((a, b) => a.id - b.id)
}

/**
 * An entry on the instance's decisions page: a line that opens in bold with its
 * number, struck through once it is answered.
 *
 *     **43 · self-improvement — runs at noon unless you say otherwise**
 *     **~~45~~ · self-improvement — answered**
 *
 * It looks for no heading. A counter once grepped `## Decisions waiting`, the
 * heading was renamed, and the count fell to zero over ten open decisions with
 * no error to notice. So entries count wherever they sit, and anything that is
 * not another digit may follow the number.
 */
const DECISION_LINE = /^\s*\*\*\s*(~~)?\s*(\d{1,5})\s*(~~)?\s*(?!\d)/

/**
 * The open decisions on the instance's page, lowest number first.
 *
 * A number struck through anywhere on the page is answered and stays answered:
 * the page keeps the original ask below the answer, and that kept copy must not
 * reopen the decision. Lines that do not open in bold with a number are prose.
 */
export function openDecisionsIn(markdown: string): readonly Decision[] {
  const seen = new Set<number>()
  const answered = new Set<number>()
  for (const line of markdown.split('\n')) {
    const match = DECISION_LINE.exec(line)
    if (match === null) continue
    const id = Number(match[2])
    seen.add(id)
    if (match[1] !== undefined || match[3] !== undefined) answered.add(id)
  }
  return [...seen]
    .filter((id) => !answered.has(id))
    .sort((a, b) => a - b)
    .map((id) => ({ id }))
}

/**
 * One link for each thing a task declared. A sentinel can list the same item twice,
 * and a reader counting links would count two deliverables. The first declaration
 * stands. Two tasks that name one file keep a link each: a link says whose work it is.
 */
function oneLinkEach(links: readonly ArtifactLink[]): readonly ArtifactLink[] {
  const byItem = new Map<string, ArtifactLink>()
  for (const link of links) {
    const item = JSON.stringify([link.task, link.path, link.href])
    if (!byItem.has(item)) byItem.set(item, link)
  }
  return [...byItem.values()]
}

/**
 * `needsHim` is `waiting.length` **by construction**. There is no path through
 * this function that produces a count and a list that disagree, which is the
 * whole of §5.4's fix.
 */
export function recapDataFor(run: Parameters<typeof readModelForRecap>[0], extras: RecapExtras = NO_EXTRAS): RecapData {
  const model = readModelForRecap(run)
  const waiting = waitingFor(model.openDecisions, extras)

  const ran: readonly TaskReport[] = model.queue
    .filter((q) => q.kind === 'resolved')
    .map((q) => {
      const spend = model.spends.get(q.task.id)!
      return {
        task: q.task.id, completion: q.completion, spend,
        ...(spend.models !== undefined || (spend.kind === 'measured' && spend.from === 'pane') ? { spendLine: spendLine(spend) } : {}),
      }
    })

  const broke: readonly Defect[] = model.faults.map((f) => ({
    what: f.fault.kind,
    at: f.at,
    fault: f.fault,
  }))

  /**
   * F-47 — what is in flight at the cutoff. `by` is `since + minutes`, which is
   * §5.2's backstop rather than a guess: the run abandons a task that outruns
   * it, so it is the latest the task can still be going.
   */
  const stillGoing: readonly StillGoing[] = model.running.map((r) => ({
    task: r.task.id,
    since: r.since,
    by: addTo(r.since, r.task.minutes),
  }))

  const artifactLinks = oneLinkEach(model.facts.sentinels.flatMap((sentinel) =>
    (sentinel.produced ?? []).map((item): ArtifactLink => ({
      task: sentinel.task,
      kind: item.kind,
      title: item.title,
      path: item.path,
      href: item.url ?? item.path,
    })),
  ))

  const laneBudgetProjection = extras.laneBudgets?.map(({ budget, readings }) => {
    const forecast = projectBudget(budget, readings, extras.now)
    return {
      lane: budget.lane,
      billingKind: budget.billingKind,
      spent: forecast.spentPct === null ? null : (forecast.spentPct * budget.amount) / 100,
      whole: budget.amount,
      unit: budget.unit,
      timeline: {
        startsAt: budget.period.startsAt,
        resetsAt: budget.resetRule.nextResetAt,
        daysLeft: Math.max(0, Math.ceil((budget.resetRule.nextResetAt - extras.now) / 86_400_000)),
      },
      forecast,
    }
  })

  return {
    counts: {
      finished: ran.filter((r) => r.completion.kind === 'finished').length,
      queued: model.queue.filter((q) => q.kind === 'pending').length,
      needsHim: waiting.length,
    },
    ran,
    broke,
    waiting,
    seeds: extras.seeds,
    carried: extras.carried,
    settled: model.settled,
    stillGoing,
    stopped: model.stopped,
    facts: recapFactsFrom(model),
    ...(artifactLinks.length === 0 ? {} : { artifactLinks }),
    ...(laneBudgetProjection === undefined || laneBudgetProjection.length === 0
      ? {}
      : { laneBudgetProjection }),
    undelivered: model.undelivered.map((u) => ({
      prompt: u.prompt,
      to: u.to,
      why: u.why,
      at: u.at,
    })),
    refusedRows: model.refusedRows,
    ambiguities: model.ambiguities,
    routing: model.routing,
    ...(model.deskShare === null ? {} : { chatShare: chatShareLine(model.deskShare) }),
  }
}

export type RecapProblem =
  | {
      readonly kind: 'count-disagrees'
      readonly field: 'needsHim'
      readonly said: number
      readonly is: number
    }
  | {
      readonly kind: 'count-disagrees'
      readonly field: 'finished'
      readonly said: number
      readonly is: number
    }
  /**
   * Decision 63 — `complete` against the two lists it was computed from.
   * `recapDataFor` cannot produce a disagreement; a hand-built recap can, and
   * `complete` is the one field a reader acts on without checking the lists.
   */
  | {
      readonly kind: 'facts-disagree'
      readonly field: 'complete'
      readonly said: boolean
      readonly is: boolean
    }
  /** More links than things declared: some item is linked twice. */
  | {
      readonly kind: 'link-repeated'
      readonly field: 'artifactLinks'
      readonly said: number
      readonly is: number
    }

/**
 * §5.4: *"The validator checks `RecapData`; the renderer is a pure function of
 * it."* This exists for a recap that arrived from somewhere other than
 * `recapDataFor` — a hand-built one, or one that crossed a boundary.
 */
export function validateRecap(r: RecapData): readonly RecapProblem[] {
  const problems: RecapProblem[] = []

  if (r.counts.needsHim !== r.waiting.length) {
    problems.push({
      kind: 'count-disagrees',
      field: 'needsHim',
      said: r.counts.needsHim,
      is: r.waiting.length,
    })
  }

  const finished = r.ran.filter((t) => t.completion.kind === 'finished').length
  if (r.counts.finished !== finished) {
    problems.push({
      kind: 'count-disagrees',
      field: 'finished',
      said: r.counts.finished,
      is: finished,
    })
  }

  /** Decision 63 — `expectedNames.every(presentNames)`, checked rather than trusted. */
  const complete = isComplete(r.facts.expected, r.facts.present, r.facts.dropped)
  if (r.facts.complete !== complete) {
    problems.push({
      kind: 'facts-disagree',
      field: 'complete',
      said: r.facts.complete,
      is: complete,
    })
  }

  const links = r.artifactLinks ?? []
  const distinct = oneLinkEach(links).length
  if (links.length !== distinct) {
    problems.push({ kind: 'link-repeated', field: 'artifactLinks', said: links.length, is: distinct })
  }

  return problems
}
