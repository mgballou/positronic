/**
 * The helpers the event handlers in `reduce/` share, and nothing else's.
 *
 * Nothing here reads an imported value at module scope, for the reason the
 * header of `reduce.ts` gives: `event.ts` and the fold import each other.
 */

import type { Spend } from '../calibrate.js'
import type { Signal } from '../completion.js'
import type { EscalationAnswer, Event, RecapKind, RunState } from '../event.js'
import type { Instant, JsonValue, PaneId, TaskId } from '../primitives.js'
import type { PromptKind } from '../prompt.js'
import type { Origin, QueueEdit } from '../queue.js'
import { QUEUE_FILE_SOURCE } from '../queue.js'

/** Union, order-preserving — the run owes each name once, in the order it arrived. */
export const owedWith = (had: readonly TaskId[], arriving: readonly TaskId[]): readonly TaskId[] => [
  ...had,
  ...arriving.filter((t) => !had.includes(t)),
]

/**
 * **What an applied edit does to what the run owes.** `queue.loaded` fires once
 * per run in practice, so on a refilling lane every task after the opening
 * queue arrives as an `add` edit. Until this existed, `owed` held the opening
 * queue and nothing else, and `RecapFacts.expected` is `owed` — so the midnight
 * run of 29 August logged one `queue.loaded` of 19 names, 30 applied edits, 38
 * `task.started` and 38 `sentinel.seen`, and the recap prompt said *19 of 19
 * tasks wrote a sentinel* and called it clean. It understated the night by half
 * and read as internally consistent, which is why it took a person comparing
 * two numbers to catch.
 *
 * `add` and `drop` are the only kinds that move it, which is what the field's
 * own contract already said: *a name is added when the run takes it into the
 * queue and removed only when an edit deliberately withdraws it*. `amend` and
 * `reorder` change a task the run already owes, not whether it owes it.
 *
 * A `drop` cannot erase a result: `applyEdit` rejects one against a running or
 * resolved task, so only a pending name is ever withdrawn here.
 */
export const owedAfterEdit = (had: readonly TaskId[], edit: QueueEdit): readonly TaskId[] => {
  switch (edit.kind) {
    case 'add':
      return owedWith(had, [edit.task.id])
    case 'drop':
      return had.filter((t) => t !== edit.task)
    default:
      return had
  }
}

export const fromTheQueueFile = (origin: Origin): boolean =>
  origin.kind === 'source' && origin.source === QUEUE_FILE_SOURCE
/**
 * A `continue-after-limit` delivered to a held task pays what it was owed,
 * after which quiet supervision resumes. A refused send leaves the debt open
 * while the row follows its delivery retry schedule.
 */
export const continuedFrom = (
  state: RunState,
  event: { readonly prompt: string; readonly to: string; readonly at: Instant },
): Pick<RunState, 'limited'> =>
  event.prompt !== 'continue-after-limit' || state.limited === undefined
    ? {}
    : {
        limited: state.limited.map((l) =>
          l.owed && String(l.task) === event.to ? { ...l, owed: false, continuedAt: event.at } : l,
        ),
      }

export const withSignal = (
  signals: RunState['signals'],
  task: TaskId,
  signal: Signal,
): RunState['signals'] => {
  const found = signals.find((s) => s.task === task)
  if (found === undefined) return [...signals, { task, signals: [signal] }]
  return signals.map((s) => (s.task === task ? { task, signals: [...s.signals, signal] } : s))
}

export const withSpend = (
  spend: RunState['spend'],
  task: TaskId,
  measured: Spend,
): RunState['spend'] => {
  const known = spend.some((s) => s.task === task)
  if (!known) return [...spend, { task, spend: measured }]
  return spend.map((s) => (s.task === task ? { task, spend: measured } : s))
}

/**
 * §6.5's worked example needs a path in `WorldEvidence.paths` before a
 * `file-exists` precondition can become satisfiable, and §6.5 types a source
 * payload as an opaque `JsonValue`. Nothing in the spec bridges the two, so
 * this reads one convention and no more: an object payload carrying a string
 * `path`.
 */
export function pathIn(payload: JsonValue): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  if (!('path' in payload)) return null
  const path: unknown = payload['path']
  return typeof path === 'string' ? path : null
}

export const started = (list: readonly TaskId[], task: TaskId): readonly TaskId[] =>
  list.includes(task) ? list : [...list, task]

/** The first start is the one kept; a restart of the same task does not move it. */
export const firstStart = (
  list: RunState['firstStarts'],
  task: TaskId,
  at: Instant,
): NonNullable<RunState['firstStarts']> => {
  const known = list ?? []
  return known.some((s) => s.task === task) ? known : [...known, { task, at }]
}

/**
 * F-52 — count one attempt at a prompt, and say whether it landed.
 *
 * Every kind is counted, because *which* prompts are worth putting again is a
 * decision and belongs in `decide.ts` beside the predicate that raised each
 * one. Counting here and deciding there keeps the fold a projection: a run that
 * put `window-exhausted` twice and landed neither is a fact about the night
 * whether or not anything re-offers it.
 *
 * **It counts events, not attempts, so a producer that writes two
 * `prompt.undelivered` lines for one send spends the budget twice.** The
 * daemon did exactly that until 19 September — a busy standing pane wrote one
 * line naming the fault and a second naming the loss — which halved
 * `RESEND_CAP` to two attempts for every kind that reads it. The cap looked
 * intact because it still bit, just sooner. One send is one line; anything
 * that adds a second must say why the attempt should count twice.
 */
export function recordAsk(
  table: RunState['asked'],
  event: { readonly prompt: PromptKind; readonly at: Instant },
  landed: boolean,
): RunState['asked'] {
  const open = table[event.prompt]
  return {
    ...table,
    [event.prompt]: {
      since: open?.since ?? event.at,
      asks: (open?.asks ?? 0) + 1,
      landed: (open?.landed ?? 0) + (landed ? 1 : 0),
    },
  }
}

/** The outcome for one `prompt.putting` arrived, so that prompt is no longer in flight. */
export function settledPut(state: RunState, prompt: PromptKind): readonly PromptKind[] {
  const putting = state.putting ?? []
  const at = putting.indexOf(prompt)
  return at === -1 ? putting : [...putting.slice(0, at), ...putting.slice(at + 1)]
}

/**
 * **Row 36 — what a dead owner left half said, read by the claim that
 * follows it.**
 *
 * A prompt still `putting` was handed to the harness and never logged either
 * way, so it counts as an ask that landed: the pane most likely holds it, and
 * `askAgain` then waits on the answer instead of putting a second copy. A
 * publish still open is marked `interrupted`, and `Reporting` waits out
 * `recapWait` for a receipt instead of publishing a second page. Both lean the
 * same way on purpose — a kill *before* the harness or the publisher took it
 * loses the one thing, which is the narrower window and the cheaper mistake.
 */
export function claimedOver(state: RunState, at: Instant): Partial<RunState> {
  const asked = (state.putting ?? []).reduce(
    (table, prompt) => recordAsk(table, { prompt, at }, true),
    state.asked,
  )
  const open = state.publishing ?? null
  return {
    asked,
    putting: [],
    publishing: open === null || state.recap !== null ? open : { ...open, interrupted: true },
  }
}

/** The row for one kind, gone. The question it asked is void, so its count is. */
export function askForgotten(table: RunState['asked'], kind: PromptKind): RunState['asked'] {
  const { [kind]: _dropped, ...rest } = table
  return rest
}

/** `queue-empty` is void, so its count and any answer to it are void too. */
export const queueEmptyVoid = (state: RunState): Pick<RunState, 'asked'> => ({
  asked: askForgotten(state.asked, 'queue-empty'),
})

export function runningWith(
  state: RunState,
  task: TaskId,
  pane: PaneId,
  since: Instant,
  placement: {
    readonly pool?: string
    readonly chainIndex?: number
    readonly waitedSeconds?: number
    readonly model?: string
  } = {},
) {
  const found = state.queue.find((t) => t.id === task)
  const without = state.running.filter((r) => r.task.id !== task)
  /**
   * A task the queue does not hold cannot be run, so it is recorded as started
   * and nowhere else. The queue holds every task the run knows about, and a
   * `queue.loaded` or `queue.edited` precedes any start in an ordered log.
   */
  if (found === undefined) return without
  return [...without, { task: found, pane, since, ...placement }]
}

const statFor = (stats: RunState['poolStats'], pool: string): RunState['poolStats'][number] =>
  stats.find((s) => s.pool === pool) ?? {
    pool,
    starts: [],
    waitedSeconds: 0,
    saturationFalls: 0,
    faultFalls: 0,
  }

export const withStat = (
  stats: RunState['poolStats'],
  pool: string,
  change: (stat: RunState['poolStats'][number]) => RunState['poolStats'][number],
): RunState['poolStats'] => {
  const next = change(statFor(stats, pool))
  return stats.some((s) => s.pool === pool)
    ? stats.map((s) => (s.pool === pool ? next : s))
    : [...stats, next]
}

export const countStart = (stat: RunState['poolStats'][number], chainIndex: number) => {
  const found = stat.starts.find((s) => s.chainIndex === chainIndex)
  const starts =
    found === undefined
      ? [...stat.starts, { chainIndex, count: 1 }]
      : stat.starts.map((s) => (s.chainIndex === chainIndex ? { ...s, count: s.count + 1 } : s))
  return { ...stat, starts }
}

export const waitFor = (
  waits: RunState['runnerWaits'],
  task: TaskId,
): RunState['runnerWaits'][number] | undefined => waits.find((w) => w.task === task)

/**
 * **An answer belongs to the escalation that was open when it arrived, and to
 * no other.**
 *
 * From M4-11 until 11 September an answer with no escalation open was held,
 * and the next `fault.escalated` opened carrying it. That was for an answer
 * racing ahead of its own ask. The ask is recorded before its prompt is put.
 * What the hold caught after that was answers to other questions: a
 * `queue-empty` answer, or one that came back after its escalation had closed.
 *
 * The night of 11 September is what that cost. The 3:35 AM `queue-empty`
 * answer was held, the 3:50 `status-line-unparseable` escalation opened
 * holding it, `decide` took it as the first valid answer and left
 * `Escalating` on the next tick, and `fileProposal` filed a row whose proposed
 * handling was refilling the midnight queue. The status-line answer, with a
 * whole proposal in it, arrived four minutes later to nothing.
 *
 * So an answer with nothing open answers nothing. It stays in `recent`, which
 * is the tail the next escalation hands her, so it is still seen — as history,
 * not as the answer.
 */
export const answered = (state: RunState, answer: EscalationAnswer): RunState =>
  state.escalation === null
    ? state
    : {
        ...state,
        escalation: { ...state.escalation, answers: [...state.escalation.answers, answer] },
      }

/**
 * F-35 — what a claim called its run, tolerating one written before the field.
 *
 * A run's title was its lane before `--run` existed, so that is what an old
 * claim means, and reading it that way costs nothing and saves a migration.
 */
export function titleOf(event: Extract<Event, { kind: 'run.claimed' }>): RecapKind {
  const said: unknown = event.title
  return typeof said === 'string' && said.length > 0 ? said : event.lane
}
