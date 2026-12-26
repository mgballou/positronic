/**
 * §5.9 — headroom is not room: what is already running is spent.
 *
 * This is the rule that got 23 August **right**. At 01:07 the window had
 * headroom and the gauntlet was running against a $40 estimate; the outstanding
 * commitment left less than the $14 the last task needed, so the scheduler
 * reserved properly and waited. `headroom` knows nothing about running tasks,
 * and a core that starts on `headroom` alone is wrong in the one place the old
 * system was right.
 */

import type { Spend } from './calibrate.js'
import { isRunnerSpend, measuredDollars } from './calibrate.js'
import { eventFold } from './event-fold.js'
import type { Headroom } from './headroom.js'
import type { Dollars, Instant, LockId, RunId, SourceId, TaskId } from './primitives.js'
import {
  NO_DOLLARS,
  addTo,
  dollars,
  isAfter,
  minusDollars,
  plusDollars,
  shortfall,
  since,
} from './primitives.js'
import type { ExternalEvent, Precondition, Task } from './queue.js'
import { matches, plannedMinutes, preconditionsOf } from './queue.js'

/**
 * What running tasks have committed and not yet spent.
 *
 * An `unmeasured` spend contributes **nothing spent**, so the whole budget
 * stays reserved. That is the conservative direction and it is deliberate: a
 * dropped cost field once read as "spent nothing" and stopped the runaway
 * backstop firing (§5.8). Here it errs toward refusing to start instead.
 */
export function remainingCommitment(
  running: readonly { readonly task: Task }[],
  spendSoFar: (t: TaskId) => Spend,
): Dollars {
  let total = NO_DOLLARS
  for (const r of running) {
    const known = spendSoFar(r.task.id)
    if (isRunnerSpend(known)) continue
    const spent = measuredDollars(known) ?? NO_DOLLARS
    total = plusDollars(total, minusDollars(r.task.budget, spent))
  }
  return total
}

/**
 * Room actually available to a **new** task.
 *
 * `unknown` is its own answer rather than nothing, because §5.1 makes unknown
 * proceed — refusing on an unknown window is what deadlocked 23 August. A zero
 * here would reintroduce that deadlock through the back door.
 */
export type FreeRoom =
  | {
      readonly kind: 'known'
      readonly dollars: Dollars
      /** When the window this figure came from is replaced. */
      readonly until: Instant
      /** What replaces it — a fresh window, less the same outstanding commitment. */
      readonly afterReset: Dollars
      /** What is left of this one before it is exhausted, less the commitment. */
      readonly toExhaustion: Dollars
    }
  | { readonly kind: 'unknown'; readonly why: 'no-panes' | 'all-stale' | 'unparseable' }
  | { readonly kind: 'none' }

export function freeRoom(h: Headroom, committed: Dollars): FreeRoom {
  switch (h.kind) {
    case 'unknown':
      return { kind: 'unknown', why: h.why }
    case 'full':
      return { kind: 'none' }
    case 'room':
      return {
        kind: 'known',
        dollars: minusDollars(h.dollars, committed),
        until: h.until,
        /**
         * The same commitment comes off both. What is running does not stop at
         * the reset, so it is still reserved out of the window that follows.
         */
        afterReset: minusDollars(h.afterReset, committed),
        toExhaustion: minusDollars(h.toExhaustion, committed),
      }
    default: {
      const never: never = h
      return never
    }
  }
}

/**
 * When the run is asking, and when it stops being allowed to start things.
 *
 * `deadline` is the lane's cutoff and `null` is a lane that has none (M6-01).
 */
export type When = {
  readonly now: Instant
  readonly deadline: Instant | null
}

/**
 * **A task is sized against the windows it will actually spend itself in.**
 *
 * `headroom` is `(ceiling% − used%) × rate` and carries no term for time, so a
 * window running out reads as a small budget however soon it refills. At 01:03
 * on 27 August the midnight run held $6.65 of room with the reset thirty-six
 * minutes away, and refused `the-big-3d-read` — $12, sixty minutes — short by
 * $5.35. Then it sat idle for thirty-seven minutes while the reset arrived and
 * paid for exactly the work it had refused.
 *
 * The rule in one sentence: **the ceiling binds what a task asks of a window it
 * does not leave, and the floor binds what it asks of a window it is about to
 * leave.** A task whose span runs past the reset is spending in two windows.
 * Each pays for the share falling in it, pro rata on the task's own minutes —
 * and the share falling in the window that is ending is measured against that
 * window's floor rather than its ceiling, because the ceiling is fifteen points
 * held back for him and a window with minutes left has nothing to hold them
 * back for. The reset restores them.
 *
 * The two share tests are returned as one figure so `shortfall` still means
 * something: the largest budget this task could have and still clear both.
 * `budget ≤ payingWindow` is exactly `share ≤ capacity` on each side.
 *
 * What it will not do:
 *
 * - **Project across a span the reset does not fall in.** A twenty-minute task
 *   at 01:03 is sized against $6.65 and refused, because it really does spend
 *   all of itself in the window that is running out. This is the clause that
 *   keeps the rule from being optimism.
 * - **Abolish the ceiling.** With no reset inside the span nothing changes, and
 *   a long task whose pro-rata share alone would exhaust the current window is
 *   still refused — a five-hour task with the reset five minutes short of its
 *   end asks nearly its whole budget of the window that is ending, and gets it
 *   measured against the floor and still comes up short.
 * - **Project past a cutoff.** A lane that ends before the reset cannot be
 *   funded by the reset: the run is over before the money lands, and a task
 *   started on that promise leaves a *Still going* line and no result.
 *
 * A window already at or past the ceiling is `full` and holds to the reset
 * rather than reaching this at all, so this never starts work on a window with
 * no room left in any sense.
 */
export function payingWindow(task: Task, room: FreeRoom, when: When): Dollars {
  if (room.kind !== 'known') return NO_DOLLARS

  const minutes = plannedMinutes(task)
  const finishes = addTo(when.now, minutes)
  if (!isAfter(finishes, room.until)) return room.dollars

  /**
   * The run has to still be alive when the money lands. `deadline` governs
   * what may start (§6.5), and `refusalFor` checks it too — but it is cheaper
   * to state the constraint here than to rely on the order of two checks
   * somewhere else.
   */
  if (when.deadline !== null && !isAfter(when.deadline, room.until)) return room.dollars

  /** The share of its planned minutes the task spends before the window resets. */
  const before = since(room.until, when.now) / minutes
  const capacity = (available: Dollars, share: number): number =>
    share <= 0 ? Number.POSITIVE_INFINITY : available / share

  return dollars(
    Math.min(capacity(room.toExhaustion, before), capacity(room.afterReset, 1 - before)),
  )
}

/**
 * The one source event kind the fold reads to take a path back out of
 * `WorldEvidence.paths`. It is spelled here rather than beside the runtime's
 * other kinds because the fold has to compare against it, and the core imports
 * nothing from the runtime; `event.ts` re-exports this binding so there is
 * still one spelling.
 */
export const FILE_REMOVED = 'file-removed'

/**
 * What the world has done, as far as the log records it. Pure evidence.
 *
 * `paths` is what is on disk **now**, as far as the log has heard, and not
 * everything that was ever seen: a `file-removed` takes its path out again. A
 * liveness marker that a worker's own watchdog deletes is the case that needs
 * it — on 13 September two rows started against a worker that had been asleep
 * for two hours, because the marker's removal never reached the fold. `finished`
 * is the opposite on purpose: a task that finished stays finished, so an
 * `after` precondition never un-meets.
 */
export type WorldEvidence = {
  readonly finished: readonly TaskId[]
  readonly verdicts?: readonly { readonly task: TaskId; readonly verdict: 'PASS' | 'FAIL' }[]
  readonly paths: readonly string[]
  readonly signals: readonly ExternalEvent[]
}

/**
 * `*` matches within one segment, `**` across segments. Enough for the
 * asset-bridge case in §6.5 and nothing more, which is the point — a glob
 * language is not a design decision this spec made.
 */
export function globMatches(glob: string, path: string): boolean {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const source = escaped
    .split('**')
    .map((part) => part.split('*').join('[^/]*'))
    .join('.*')

  /**
   * **A relative glob matches at a segment boundary, not only at the start.**
   *
   * §6.5's own worked example writes `{ file-exists: 'assets/<id>/*.png' }`, and
   * a `path` source reports the **absolute** path of the file it saw. Anchored
   * at `^`, the spec's example can never match anything the spec's own source
   * produces — M4-08 found it by having to write the glob absolute before the
   * asset bridge would fire at all.
   *
   * An absolute glob still anchors at the start, so a caller that means *this
   * exact path* can still say so.
   */
  const anchor = glob.startsWith('/') ? '^' : '(?:^|/)'
  return new RegExp(`${anchor}${source}$`).test(path)
}

/** The last signal `source` sent. Every waiting row and every source asks for one on each tick. */
export const newestSignal = (signals: WorldEvidence['signals'], source: SourceId): ExternalEvent | undefined =>
  newestBySource(signals).get(source)

const newestBySource = eventFold<ExternalEvent, Map<SourceId, ExternalEvent>>(() => new Map(), (newest, signal) => {
  newest.set(signal.source, signal)
})

type SignalWait = Extract<Precondition, { readonly kind: 'signal' }>

/**
 * Whether any signal so far meets `wait`. Each wait keeps its own answer, and reads only the signals
 * that arrived since. It is known by what it asks for: the weekly controller makes its rows' waits anew on each tick.
 */
function everHeard(wait: SignalWait, signals: WorldEvidence['signals']): boolean {
  const heard = heardBy(signals), asks = JSON.stringify([wait.source, wait.match])
  const answer = heard.get(asks) ?? { met: false, read: 0 }
  heard.set(asks, answer)
  for (; !answer.met && answer.read < signals.length; answer.read += 1) {
    const signal = signals[answer.read]!
    answer.met = signal.source === wait.source && matches(wait.match, signal)
  }
  return answer.met
}

/** The answers kept for one run's signals. A wait reads the signals itself, so a new one leaves the answers as they are. */
const heardBy = eventFold<ExternalEvent, Map<string, { met: boolean; read: number }>>(() => new Map(), () => {})

/**
 * `now` is required rather than optional for the reason `runnable`'s `when` is:
 * only a `signal` with `withinMs` reads it, and a caller that forgot it would
 * silently get a latch back — the gate that let a measurement run against
 * someone else's model on 22 September. **The evaluator runs no command.** A
 * fresh reading is the source's job (`everyMs`); this only asks how old the
 * newest one is.
 */
export function preconditionMet(p: Precondition, world: WorldEvidence, now: Instant): boolean {
  switch (p.kind) {
    case 'always':
      return true
    case 'after-pass':
      return p.tasks.every((t) => world.finished.includes(t) && passed(t, world))
    case 'after':
      return p.tasks.every((t) => world.finished.includes(t))
    case 'file-exists':
      return world.paths.some((path) => globMatches(p.glob, path))
    case 'signal': {
      if (p.withinMs === undefined) return everHeard(p, world.signals)
      const newest = newestSignal(world.signals, p.source)
      return (
        newest !== undefined && since(now, newest.at) <= p.withinMs && matches(p.match, newest)
      )
    }
    default: {
      const never: never = p
      return never
    }
  }
}

export type LockHold = {
  readonly lock: LockId
  readonly by: TaskId
  /**
   * Row 34 — the run holding it, when that is another run on this machine.
   * Absent for a hold of this run's own, which is every hold `lock.taken`
   * folds; set only by `lock.elsewhere`. A run's own release and its own
   * takes never touch a hold that carries one.
   */
  readonly run?: RunId
}

/**
 * Row 34 — a lock another run on this machine holds: which lock, for which of
 * that run's tasks, and which run. `lock.elsewhere` carries the whole set.
 */
export type LockElsewhere = {
  readonly lock: LockId
  readonly task: TaskId
  readonly run: RunId
}

const passed = (task: TaskId, world: WorldEvidence): boolean =>
  world.verdicts?.find((v) => v.task === task)?.verdict === 'PASS'

export function failedReview(tasks: readonly TaskId[], world: WorldEvidence): string | undefined {
  const task = tasks.find((t) => world.finished.includes(t) && !passed(t, world))
  if (task === undefined) return undefined
  const verdict = world.verdicts?.find((v) => v.task === task)?.verdict
  return `${task}: ${verdict ?? 'missing verdict'} (after-pass requires PASS)`
}

export type RunnableVerdict =
  | { readonly kind: 'runnable' }
  | {
      readonly kind: 'blocked'
      readonly why: 'precondition-unmet'
      readonly precondition: Precondition
      readonly detail?: string
    }
  | {
      readonly kind: 'blocked'
      readonly why: 'lock-held'
      readonly lock: LockId
      readonly by: TaskId
      /** Set when the holder is another run's task (`LockHold.run`). */
      readonly run?: RunId
    }
  | { readonly kind: 'blocked'; readonly why: 'no-room'; readonly shortfall: Dollars }

/**
 * `runnable(task) = preconditions satisfied ∧ lock free ∧ estimate ≤ freeRoom`.
 *
 * Order matters for the record rather than for the answer: Appendix A's
 * checkpoint 1 is graded on the lock because the lock is the simpler and
 * sufficient cause, and the reservation arithmetic agrees with it.
 *
 * `freeRoom` is now two figures and a moment rather than one figure, and
 * `payingWindow` picks between them. `when` is required rather than optional on
 * purpose: a caller that forgot it would silently get 27 August back.
 */
export function runnable(
  task: Task,
  world: WorldEvidence,
  held: readonly LockHold[],
  room: FreeRoom,
  when: When,
): RunnableVerdict {
  for (const p of preconditionsOf(task)) {
    if (!preconditionMet(p, world, when.now)) {
      const detail = p.kind === 'after-pass' ? failedReview(p.tasks, world) : undefined
      return { kind: 'blocked', why: 'precondition-unmet', precondition: p, ...(detail === undefined ? {} : { detail }) }
    }
  }

  if (task.lock !== null) {
    const taken = held.find((h) => h.lock === task.lock)
    if (taken !== undefined) {
      return {
        kind: 'blocked',
        why: 'lock-held',
        lock: taken.lock,
        by: taken.by,
        ...(taken.run === undefined ? {} : { run: taken.run }),
      }
    }
  }

  switch (room.kind) {
    case 'unknown':
      return { kind: 'runnable' }
    case 'none':
      return { kind: 'blocked', why: 'no-room', shortfall: task.budget }
    case 'known': {
      const paying = payingWindow(task, room, when)
      return task.budget <= paying
        ? { kind: 'runnable' }
        : { kind: 'blocked', why: 'no-room', shortfall: shortfall(task.budget, paying) }
    }
    default: {
      const never: never = room
      return never
    }
  }
}
