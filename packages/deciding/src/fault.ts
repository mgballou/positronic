/**
 * §6.1 — Degraded never gives up on its own.
 *
 * > *"'gave up too easily' is how I feel about many of the failures we've
 * > endured — your judgement engine could have found a way to keep doing work …
 * > but you didn't."*
 *
 * That is 23 August exactly. Dispatch read a window as full, refused, and
 * stopped. So an unhandled condition is a **handoff to inference, not a stop**,
 * and recovery policy is data per fault kind rather than branches in the loop.
 */

import type { Dollars, Duration, Instant, JsonValue, TaskId } from './primitives.js'
import { addTo, millis, mins, secs } from './primitives.js'

export type Fault =
  | { readonly kind: 'harness-unreachable'; readonly detail: string }
  | { readonly kind: 'workspace-locked'; readonly path: string }
  /**
   * The same lock file, and a different condition.
   *
   * 25 August, 01:02:46: the first instance's refresh job took `.git/index.lock`
   * and held it 63 seconds because 1Password was locked. The run had no agent
   * of its own running, so nothing it had started could be holding it — and it
   * spent nine backoffs in five minutes and escalated `recover-unknown-state`
   * at a person, asking what an ordinary scheduled commit was.
   *
   * A repo with a job on a timer has a competing git in it sometimes. That is
   * a **normal condition on a shared repository**, not an unknown state, and
   * the two differ in exactly one observable: whether this run started
   * anything that could be holding the lock. When it did, `workspace-locked`
   * stands — the run may be deadlocking itself, and three minutes is the right
   * amount of patience for that. When it did not, the wait should outlast a
   * scheduled commit rather than a person's attention span.
   *
   * `why` carries that distinction into the log, so the event says which of
   * the two it is rather than leaving the reader to infer it from the ceiling.
   */
  | { readonly kind: 'workspace-contended'; readonly path: string; readonly why: string }
  | { readonly kind: 'credentials-locked'; readonly op: string }
  | { readonly kind: 'append-failed'; readonly detail: string }
  | { readonly kind: 'budget-exceeded'; readonly task: TaskId; readonly spent: Dollars }
  | { readonly kind: 'status-line-unparseable'; readonly panes: number }
  | { readonly kind: 'control-malformed'; readonly path: string; readonly detail: string }
  /**
   * M4-02. The pane is alive and mid-turn, so the prompt was accepted by
   * nobody and `ClaudeCodeHarness` has already resent it three times. Before
   * this member it fell through to `unknown` — **and an `unknown` escalates by
   * prompting the same agent that just refused.** A busy assistant turned every
   * prompt into an unmodelled fault and a run that wanted to say one thing said
   * nothing and recorded three faults.
   */
  | { readonly kind: 'agent-busy'; readonly agent: string; readonly resends: number }
  /**
   * §7 row 15. The pane sits at a dialog — the folder-trust prompt is the one
   * that has actually happened, at M3-17, and it stopped a real run until a
   * person answered it by hand. `ClaudeCodeHarness.start` deliberately returns
   * a `blocked` agent rather than throwing, because refusing there would throw
   * away a live pane. This is what the caller reads that with, and it is what
   * finally gives row 15's `agent-blocked` prompt a producer.
   */
  | {
      readonly kind: 'agent-blocked'
      readonly agent: string
      readonly detail: string
      /**
       * The screen under the block, verbatim, and **separate from `detail` on
       * purpose.**
       *
       * `detail` is a sentence this fault composes and `summarise` prints it on
       * one line beside every other fault; a multi-line screen folded into it
       * would wreck every place a fault is summarised. So the words go in their
       * own field, where the `agent-blocked` template is the only reader.
       *
       * The empty string means no reading stands behind the fault — a producer
       * with no pane in hand. It is rendered as a stated absence rather than as
       * a blank hole, because a prompt with a gap where the question should be
       * reads as a truncation rather than as a fact.
       */
      readonly dialog: string
    }
  /**
   * F-07, and the decision `blocked.md`'s M1-10 entry deferred out loud.
   *
   * §5.3 lists eighteen `PromptKind`s and `source-failed` was the one with no
   * fault behind it, so **the eighteenth prompt could never be emitted**. The
   * entry named the two ways to close it — a new fault kind with its own
   * `RECOVERY` row, or folding a dead source into `unknown` — and left the
   * choice to whoever owned it.
   *
   * This is the first. `unknown` would have worked and would have been worse:
   * it escalates to `recover-unknown-state`, which asks *what is this?* about a
   * condition that is perfectly well understood. §6.5's own directive for a
   * dead source is specific — unblock the tasks waiting on it or run without
   * them — and that is a different question, so it gets a different prompt.
   */
  /**
   * The first launchd run, and it is a race rather than a wall.
   *
   * `ClaudeCodeHarness` creates a herdr workspace and immediately calls
   * `agent.start` on its root pane. herdr answers `agent_pane_busy` until the
   * shell in that pane reaches an interactive prompt, and the adapter retries
   * `paneBusyRetries` times before throwing `AgentStartRefused.noPaneAvailable`.
   *
   * Measured on 24 August: the shipped budget is seven attempts at 400ms —
   * **2.4 seconds** — and a fresh herdr shell on that machine needed three. The
   * same `agent.start` succeeded first try after a four second wait. So the
   * daemon lost by about half a second, filed it as `unknown`, and escalated on
   * the first tick with no retry.
   *
   * Retrying is obviously right here and escalating obviously wrong: a start is
   * cheap to repeat and the condition clears on its own, so an escalation
   * spends a human turn on a coin flip.
   */
  | {
      readonly kind: 'agent-start-refused'
      /**
       * The name the start asked for. It read `'start'` on every line this
       * fault ever wrote, because `faultFrom` was handed the seam **call** and
       * put that in the field — so the escalation of 12 September asked a
       * person about *"agent-start-refused: start after 0 attempts"*, which
       * names no agent at all. The caller supplies the name now.
       */
      readonly agent: string
      /**
       * The queue row this start was for, or `null` for a start that is not a
       * task's — the helper desk opens through the same seam and has no row
       * behind it.
       *
       * It is here so a retry can re-issue the start rather than wait beside
       * it: `reattemptFor` reads this field and nothing else. A line written
       * before the field carries none, and a replayed retry then does what it
       * always did, which is wait.
       */
      readonly task: TaskId | null
      readonly attempts: number
      readonly detail: string
    }
  | { readonly kind: 'source-dead'; readonly source: string; readonly detail: string }
  /**
   * §5.2 makes the sentinel the sole evidence a task finished, and until this
   * member that evidence was never read before it was believed.
   *
   * `GitWorkspace.sentinels` parsed each file and, on failure, set the parsed
   * value to `null` and carried on: the task id fell back to the filename and
   * `outcome` was optional, so a file called `<task>.json` holding `{}`, or
   * half a line of garbage, or nothing at all, closed that task as finished and
   * the recap quoted an empty outcome. The one thing an agent leaves behind was
   * the one thing nothing checked.
   *
   * **A file the core cannot read is not a report, and a task with no report is
   * not finished.** So the run refuses it and says so, which is a task somebody
   * needs to look at rather than a night that ends — the sentinel is left where
   * it is until the fault is answered, because the file is the whole record of
   * whatever the agent thought it was doing.
   *
   * The agent repo's own writer is not a defence. The first instance writes through
   * `scripts/sentinel.py write`, which refuses a bad task id and an empty
   * outcome before the file exists — and that bound belongs to that
   * installation and does not travel. A different agent repo writes its own
   * sentinels its own way, and the core has to hold the line for all of them.
   */
  | { readonly kind: 'sentinel-unreadable'; readonly task: TaskId; readonly detail: string }
  | { readonly kind: 'unknown'; readonly detail: string; readonly snapshot: JsonValue }

export type FaultKind = Fault['kind']

export type Recovery =
  | { readonly kind: 'retry'; readonly every: Duration; readonly upTo: number }
  | { readonly kind: 'escalate' }
  | { readonly kind: 'retry-then-escalate'; readonly every: Duration; readonly upTo: number }

/**
 * **A known fault retries; an unknown one escalates immediately.** Retrying a
 * state nobody modeled just wastes the window — that is precisely the shape of
 * the nine failed heartbeat attempts, which retried an impossible thing every
 * ten minutes for eighty minutes.
 *
 * Config replaces this table without a pull request (§12.6). The governance
 * line and the config boundary are the same line: config is hers, code is a PR.
 */
export const RECOVERY: Readonly<Record<FaultKind, Recovery>> = {
  'harness-unreachable': { kind: 'retry-then-escalate', every: mins(1), upTo: 6 },
  'workspace-locked': { kind: 'retry-then-escalate', every: secs(20), upTo: 9 },
  /**
   * Thirty minutes, at the same twenty seconds. `refresh.sh` waits two minutes
   * for the repo lock and skips its hour; a hung 1Password prompt held the
   * index for one minute and could have held it longer. Ninety attempts
   * outlast every one of those and still end at a person if the repo is
   * genuinely wedged — which is §6.1's rule, that Degraded never gives up on
   * its own but does eventually ask.
   */
  'workspace-contended': { kind: 'retry-then-escalate', every: secs(20), upTo: 90 },
  'credentials-locked': { kind: 'escalate' },
  'append-failed': { kind: 'retry-then-escalate', every: secs(5), upTo: 3 },
  'budget-exceeded': { kind: 'escalate' },
  /**
   * **A roll looks exactly like a new status bar for as long as it lasts.**
   * When the five-hour window rolls, a pane stops painting its `5h` figure until
   * its agent next speaks, so for that stretch every pane reads `absent`.
   *
   * Every one ever raised has been a roll. Six runs between 25 August and 11
   * September raised it, each within ten seconds of a reset face's minute, and
   * in each a pane painted the next window's face 15 to 82 seconds later. All
   * six escalated on sight, and no status bar has changed shape in that time.
   *
   * A bar that has really changed shape stays unreadable through all eight, so
   * the escalation §5.1 wants still comes, two minutes late at the default
   * fifteen-second tick — half again the slowest roll on record. The tick floors
   * the spacing anyway, so the row says what the run actually does. The retry
   * is a re-read and not a wait: `degraded` clears the fault on the first tick
   * a pane paints again (`stillStands` in `decide.ts`).
   *
   * **A re-read only clears it once somebody speaks**, and on 14 September
   * nobody did. The window rolled at 5:00 AM, the one working pane was busy in
   * a long command and the desk was idle, so every pane stayed blank for 2
   * minutes 40 seconds. All eight retries were spent by 5:02:28, and the
   * escalation itself woke the desk, which painted `5h 0% →10:00am` sixteen
   * seconds later. So the fault is not raised at all inside `ROLL_GRACE` of
   * the reset the run last read (`justRolled` in `headroom.ts`), and these
   * eight retries are for a blank bar outside it.
   */
  'status-line-unparseable': { kind: 'retry-then-escalate', every: secs(15), upTo: 8 },
  'control-malformed': { kind: 'escalate' },
  /**
   * **Wait, do not shout.** Escalating a busy agent means prompting the busy
   * agent, which is the loop M4-02 found. Six tries a minute apart outlasts an
   * ordinary turn; an agent still busy after that is a real problem and the
   * escalation is then worth its cost.
   */
  'agent-busy': { kind: 'retry-then-escalate', every: mins(1), upTo: 6 },
  /**
   * A dialog is answered by a person, and retrying cannot answer it. But a
   * dialog also clears the moment somebody does, so a short retry is what
   * turns *he answered it* into *the run carried on* rather than into an
   * escalation nobody needed to read.
   */
  'agent-blocked': { kind: 'retry-then-escalate', every: secs(30), upTo: 10 },
  /**
   * Straight to her. Retrying cannot restart a source — `ProcessSource` holds
   * one child and never spawns another — so a backoff would spend the window
   * learning nothing, which is the shape §6.1 is written against.
   */
  /**
   * Five seconds is twice the whole shipped pane-busy budget, so a retry lands
   * well clear of the race that caused it.
   *
   * **Six became three when the retry started costing something.** A retry
   * here is a start now (`reattemptFor`), and a start waits `startupTimeout`
   * before it gives up — 180 seconds since `2fc3708`. Six of those is eighteen
   * minutes in which the run holds `Degraded`, dispatches nothing and retires
   * nothing, all about one row. Three is nine minutes, which outlasts every
   * cold start this has been seen to take, and it is three real attempts where
   * six waits of five seconds were no attempt at all. Config widens it without
   * a pull request if a slower machine ever wants it (§12.6).
   */
  'agent-start-refused': { kind: 'retry-then-escalate', every: secs(5), upTo: 3 },
  'source-dead': { kind: 'escalate' },
  /**
   * Straight to her, and for the same reason a dead source goes: retrying
   * cannot make a file parse. The bytes on disk are what they are and reading
   * them nine more times learns nothing, which is the shape §6.1 is written
   * against.
   */
  'sentinel-unreadable': { kind: 'escalate' },
  unknown: { kind: 'escalate' },
}

export const recoveryFor = (
  fault: Fault,
  table: Readonly<Record<FaultKind, Recovery>> = RECOVERY,
): Recovery => table[fault.kind]

export type RecoveryStep =
  | { readonly kind: 'retry-at'; readonly at: Instant; readonly attempt: number }
  | { readonly kind: 'escalate' }

/**
 * §6's diagram: *`Degraded → Escalating: retries exhausted, or fault is
 * unknown`.* So an exhausted budget escalates whichever shape the policy took
 * — `retry` and `retry-then-escalate` differ in what they say, not in where
 * they end, and nothing in the shipped table uses the bare `retry`.
 */
export function nextStep(r: Recovery, attemptsSoFar: number, now: Instant): RecoveryStep {
  switch (r.kind) {
    case 'escalate':
      return { kind: 'escalate' }
    case 'retry':
    case 'retry-then-escalate':
      return attemptsSoFar >= r.upTo
        ? { kind: 'escalate' }
        : { kind: 'retry-at', at: addTo(now, r.every), attempt: attemptsSoFar + 1 }
    default: {
      const never: never = r
      return never
    }
  }
}

/* ---------------------------------------------------------------- probe -- */

/**
 * **What a retry re-tests.**
 *
 * A retry used to be a sleep. `nextStep` said *wait twenty seconds*, `degraded`
 * held for twenty seconds, and the tick after it recorded an attempt whose
 * whole content was *waited out backoff N and let the run try again*. Nothing
 * between the raise and the escalation ever looked at the condition again, so
 * the only thing on this machine that could clear a self-clearing fault was a
 * person reading a prompt at 8am.
 *
 * The 2026-08-26 midnight run is what that costs. `harness-unreachable` stood
 * through 84 `prompt.undelivered` while the daemon was demonstrably delivering
 * prompts to the same pane — `agent.list` resolved the name on the first try by
 * hand. `workspace-contended` took 91 backoffs from 07:04 to 07:56 against a
 * `.git/index.lock` that `ls`, `lsof` and `ps` all said was not there, and
 * `workspace-locked` did the same thing four more times. Six escalations, six
 * conditions checked by hand, six of them already false. Roughly three hours of
 * a nine-hour run went to held ticks.
 *
 * So a fault kind that can be re-observed carries a probe, the shell evaluates
 * it before `decide` runs, and a fault whose condition has gone is cleared
 * rather than waited out. **An escalation then means the condition is real**,
 * which is the only case a person can help with.
 *
 * This is what a retry *does*, not how many it gets or how far apart. §12.6
 * lets config widen a budget and forbids changing how retries work; the table
 * above and `nextStep` are untouched.
 */
export type FaultProbe =
  /**
   * Stat the lock path. **Three of them, about a second apart**, because git
   * takes `.git/index.lock` for a millisecond on every index write and a single
   * stat that catches one of those is how a fault gets raised against a repo
   * nobody is holding. The condition stands only if it survives all three.
   */
  | {
      readonly kind: 'lock-held'
      readonly path: string
      readonly confirmations: number
      readonly apart: Duration
    }
  /**
   * Resolve the assistant's name through the harness. The shell supplies the
   * name — it is the one thing about this fault the core is not allowed to know
   * (§12.5) — and a resolution of any kind means the harness is answering.
   */
  | { readonly kind: 'agent-unresolvable' }

/**
 * The probe for a fault kind, or `null` where there is nothing to re-observe.
 *
 * `null` is the honest answer for most of the table and not a gap in it. An
 * `append-failed` is known only by trying the append again, which is the retry
 * itself; a busy or blocked agent is re-read by `status` on the tick that
 * prompts it; a status line that will not parse is re-read by the `window.read`
 * every tick already appends, which `decide` asks without the shell's help; and
 * the kinds that escalate on sight never retry at all. Adding a probe that
 * guesses would put a false clear where a real retry belongs.
 */
export function probeFor(fault: Fault): FaultProbe | null {
  switch (fault.kind) {
    case 'workspace-locked':
    case 'workspace-contended':
      return { kind: 'lock-held', path: fault.path, confirmations: 3, apart: millis(300) }
    case 'harness-unreachable':
      return { kind: 'agent-unresolvable' }
    default:
      return null
  }
}

/* ----------------------------------------------------------- reattempt -- */

/**
 * **What a retry re-issues**, beside `FaultProbe`'s *what a retry re-tests*.
 *
 * The probe closed half of a retry that did nothing: a condition that had gone
 * is now cleared rather than waited out. This closes the other half, which is a
 * condition that only goes when the run tries again. A start refused by a
 * machine that was busy at that second is exactly that — nothing on the box
 * clears it, and nothing observes it clearing either. There is no pane to stat
 * and no name to resolve, because `ClaudeCodeHarness.start` closes the
 * workspace it made when the start then fails. The only thing that can learn
 * whether the condition still holds is another start.
 *
 * 2026-09-12-midnight is the measurement. Three agents were started on one
 * dispatch tick; two missed the sixty-second readiness window and one,
 * `core-a-second-answer-is-heard`, came up and worked — so the launch path was
 * healthy and the two failures were contention, on a machine carrying 6.5 GB of
 * swap and 33 `claude` processes. The run then spent six backoffs over 113
 * seconds writing *waited out backoff N* and escalated. **No start was
 * attempted between the raise and the escalation**, so the escalation reported
 * a condition nobody had re-tested, about a task the fault did not even name.
 */
export type FaultReattempt =
  /**
   * Start the row again. It is `start-task` and not a new command, so every
   * guard on that path still runs — the sentinel check, the adoption of a pane
   * already answering to the name, the refusal of a row with no `cwd`.
   */
  { readonly kind: 'restart-task'; readonly task: TaskId }

/**
 * What this fault's retry should re-issue, or `null` where a retry has nothing
 * to re-attempt and is the wait it has always been.
 *
 * `null` is the honest answer for most of the table, for `probeFor`'s reason
 * turned around: an `append-failed` retries by the run appending again, a busy
 * or blocked agent by the tick that prompts it prompting again, and the kinds
 * that escalate on sight never retry at all. Only a refused start has a
 * re-attempt nothing else in the loop will make.
 */
export function reattemptFor(fault: Fault): FaultReattempt | null {
  if (fault.kind !== 'agent-start-refused') return null
  /**
   * `?? null` rather than `=== null`, because a `fault.raised` written before
   * the field carries no `task` at all and replays as `undefined`.
   */
  const task = fault.task ?? null
  return task === null ? null : { kind: 'restart-task', task }
}
