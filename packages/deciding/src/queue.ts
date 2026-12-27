/**
 * §5.5, §5.6, §6.5 — the queue is live, and only what has not started may
 * change.
 *
 * The old queue was a snapshot taken once at midnight. That is why nothing
 * could be added to a running night, and why a run that finished early left the
 * window unspent. Here the queue is a projection of the log like everything
 * else, so adding to it is an append.
 */

import { absPath, addTo, isAfter, sourceId } from './primitives.js'
import type {
  AbsPath,
  Dollars,
  Duration,
  Instant,
  JsonValue,
  LockId,
  PaneId,
  RuleId,
  SessionId,
  SourceId,
  TaskId,
} from './primitives.js'
import type { Completion } from './completion.js'
import type { TaskAgentConfig } from './config.js'
import type { RoutingOverride } from './routing.js'
import { whyNotAnAgentName } from './agent.js'

export type { LockId } from './primitives.js'

/**
 * §5.6 — every command records who steered. This is not bookkeeping. It is what
 * makes *"the assistant is steering the core"* literally true in the record
 * rather than a way of talking about it.
 *
 * §5.6 writes the two human-facing members by the assistant's and the
 * owner's names. §12.5 forbids this package knowing either name — a reference
 * to the assistant inside it is a bug rather than a shortcut — so they are the
 * roles those names stand for. The
 * meaning is unchanged: policy, the world, the assistant, the person.
 */
export type Origin =
  | { readonly kind: 'schedule' }
  | { readonly kind: 'source'; readonly source: SourceId }
  | { readonly kind: 'agent'; readonly session: SessionId }
  | { readonly kind: 'human'; readonly via: 'chat' | 'cli'; readonly operator?: string | undefined }
  | { readonly kind: 'core'; readonly rule: RuleId }

/**
 * §6.5. What a source event has to look like for a precondition to be satisfied.
 *
 * `field` is why this is not two members. `ProcessSource` has always emitted
 * `code` and `signal` in its payload, and `event-kind` cannot read either — so
 * a task blocked on `process-exited` became runnable *because* the child was
 * SIGKILLed, and **a killed check and a passing check were the same event to
 * the run**. That is a task starting on a build that did not pass, measured at
 * M4-09. Reading one field is the smallest thing that tells them apart.
 *
 * `all` is what makes that usable: a precondition holds one `Matcher`, and the
 * useful statement is *this kind **and** this field*, never one alone.
 */
export type Matcher =
  | { readonly kind: 'any' }
  | { readonly kind: 'event-kind'; readonly is: string }
  | { readonly kind: 'field'; readonly field: string; readonly equals: JsonValue }
  | { readonly kind: 'all'; readonly of: readonly Matcher[] }

export type Precondition =
  | { readonly kind: 'always' }
  | { readonly kind: 'after' | 'after-pass'; readonly tasks: readonly TaskId[] }
  | { readonly kind: 'file-exists'; readonly glob: string }
  | {
      readonly kind: 'signal'
      readonly source: SourceId
      readonly match: Matcher
      /**
       * **How old the source's newest event may be, when a latch is the wrong
       * answer.** Absent, a `signal` is met by any matching event the run has
       * ever heard, and stays met — right for *CI passed*, which does not un-pass.
       *
       * Present, it is met only when the **newest** event from `source` matches
       * and is no older than this. The newest, and not any match inside the
       * window: a free reading 90 seconds ago and a held one 20 seconds ago is a
       * held GPU, and a window that let the older one answer would start the row
       * against it. It pairs with a `process` source's `everyMs`, which keeps the
       * newest reading new; a command that hangs stops producing readings, and
       * the window is what turns that silence into *unmet* rather than a stale
       * yes.
       *
       * Rows written before this field carry none and latch exactly as before.
       */
      readonly withinMs?: Duration
    }

export type Task = {
  readonly id: TaskId
  /** What it may spend before the backstop fires. */
  readonly budget: Dollars
  /** The wall-clock backstop `completionOf` derives from (§5.2). */
  readonly minutes: Duration
  /**
   * **The time the row plans to take**, when the queue row says so. Deadline
   * fit reads it in place of `minutes`, which stays the backstop: a row whose
   * backstop is four hours but whose plan is forty-five minutes may start an
   * hour before the deadline.
   */
  readonly planMinutes?: Duration
  /** An agent-maintained checkpoint. Its updates count as activity. */
  readonly stateFile?: AbsPath
  /** Set only on the one recovery attempt derived from an abandoned row. */
  readonly resumeOf?: TaskId
  readonly lock: LockId | null
  /** The row's project name, used when no lock says which repo it reaches. */
  readonly project?: string
  readonly selfWork?: boolean
  /** The row reviews or fixes a pull request; lane project shares leave it out. */
  readonly prFollowUp?: boolean
  /**
   * **Where the agent is told what the work is**, relative to the agent repo.
   *
   * §8 starts a task agent with `args: [task.id]` and nothing else, and §13.1
   * makes that id an agent name — `[a-z][a-z0-9_-]{0,31}`. So the id cannot
   * carry a brief and until this field there was nowhere that could: a task
   * agent started knowing only what it was called.
   *
   * M3-17 did not hit it because its task was `write-the-landing-note` and the
   * name was the instruction. Anything real needs a paragraph, and a paragraph
   * living only in a convention is a paragraph nothing can check.
   *
   * **Required, which is his call and is the strong reading.** A queue file
   * holding a task with no brief now fails to parse — the whole file, loudly,
   * naming the task — rather than starting an agent that burns its budget
   * working out what it is for. The cost is that `write-the-landing-note` is no
   * longer legal without a file beside it, and that is the trade he took.
   */
  readonly brief: string
  /**
   * **The directory the agent's pane is opened in, before its session starts.**
   *
   * His rule, 5 September: *"a pane is opened in the dread-majesty repo. then
   * the claude session is invoked there, starting within dread-majesty from
   * before any prompt is ever sent."* `AgentSpec.cwd` is what carries that —
   * `ClaudeHarness` calls `workspaceCreate(cwd, name)` and only then
   * `agentStart` in the pane it made, so the process really does begin in this
   * directory rather than reaching it afterwards.
   *
   * **Separate from `lock`, and they are different ideas.** A lock is a mutex:
   * it stops three agents branching in one checkout at concurrency 3. A cwd is
   * a place. Two rows may hold the `atlas` lock and want different directories
   * — one the checkout, one a linked worktree — which no lock-to-path map can
   * say.
   *
   * **`null` does not start.** The old behavior was `cwd: workspace.root` at
   * the start site, so a row that writes Godot began inside the agent repo and
   * read that repo's `CLAUDE.md`, skills and identity before its own brief; it
   * then reached its real repo with `cd <repo> && …`, which Claude Code's
   * auto-mode classifier blocks, and three blocks raise a dialog that stops the
   * pane. That is `m7-daemon-cli-harness` at 02:50 on 5 September, an hour in
   * and three pull requests deep. A fallback to the agent repo would reproduce
   * it for every row that omits the field and nothing would say so, so both
   * gates refuse instead: `readQueue` will not hand on a row without a usable
   * one, and `#start` will not start a task whose `cwd` is `null`.
   *
   * Optional on the type rather than required, because a required field on a
   * type this widely constructed is not a free choice — see `CLAUDE.md` on the
   * frozen fixture. A `Task` built before this field carries none, which is a
   * task that cannot start rather than one that starts at the desk.
   */
  readonly cwd?: AbsPath | null
  /**
   * The row's class, as the agent repo writes it — the key into
   * `taskAgents.byClass`. Absent takes `taskAgents.default`.
   */
  readonly class?: string
  /** The work kind used by the release routing table. */
  readonly workKind?: string
  /**
   * **The model that wrote the code a `review` row reviews.** Admission ranks
   * it in `reviewTiers` and starts the reviewer on the next tier above, so a
   * review never runs on the author's own model or a lower one. A `review` row
   * without it, or naming a model the list does not rank, is refused.
   */
  readonly authorModel?: string
  /** The row writes a large output; admission holds it while free disk is under the floor. */
  readonly largeOutput?: boolean
  /** The configured host the row is pinned to. */
  readonly host?: string
  /**
   * Repo-relative files or folders the row writes. The daemon holds a pending
   * row while an earlier row or an open pull request overlaps them, and lifts
   * the hold once that pull request is no longer open.
   */
  readonly paths?: readonly string[]
  /**
   * The row's own answer to the routing table — a family, an effort, a
   * step-up chain, or any of them. It replaces the table's answer and still
   * yields to the row's `agent`, its class and the default, as the table does.
   */
  readonly routingOverride?: RoutingOverride
  /** A row's own runner(s), which win over its class's. */
  readonly agent?: TaskAgentConfig | readonly TaskAgentConfig[]
  /**
   * **The pools this row's chain may land on, and none other.**
   *
   * A chain says *what to try next*; until this field there was no way to say
   * *and no further*. On `2026-09-22-midnight` the `code` class chain was
   * `claude-opus-4-6[1m]` on the `claude` pool with `waitMinutes: 8`, then
   * `gpt-5.6-luna` on `codex-luna`. `brick-arena-live-split-screen` waited out
   * the eight minutes — `runner.fell`, `waitedSeconds: 491` — and started on
   * Codex at 12:12:30 AM. It was cancelled: *"i cancelled bricks arena. i
   * didnt tell you to use codex tonight"*.
   *
   * The workaround was an explicit `agent` block written onto all twelve rows
   * by hand. It works, because a one-link chain is already its own last link
   * and `runnerAdmissionFor` waits on the last link forever — but it *replaces*
   * the class chain rather than bounding it, so the row also loses the
   * wait-and-retry the chain exists to provide, and it is twelve edits a night.
   *
   * A pin keeps the chain and cuts it short: `pinnedChainFor` drops every link
   * whose pool is not named here, and what is left is walked exactly as before.
   * `pools: ['claude']` is *Claude or nothing* — it waits rather than starting
   * elsewhere. `pools: ['claude', 'codex-luna']` is tonight's behavior written
   * down. The names are matched exactly: a parent does not admit its children,
   * because a row that meant `codex-luna` and wrote `codex` should hear
   * `pin-names-no-runner` rather than quietly get a seat it did not name.
   *
   * Absent is every pool, which is every chain that existed before this field
   * — so a `Task` built before it is unaffected and nothing folds it.
   */
  readonly pools?: readonly string[]
  /**
   * **The situational blocks this row's work needs**, as keys into
   * `prompts.fragments` — `film`, `game-code`. Five of the six conditions in
   * `FRAGMENT_KEYS` are facts about what the brief asks for, and the filer is
   * the only one who has read it, so the row says. `fragmentsFor` reads it for
   * the task brief and for nothing else.
   *
   * Absent is none, and none is the fallback on purpose: sending every block
   * is the state `prompts.fragments` was made to leave. A key the config holds
   * no text for is not sent. A `Task` built before this field carries none,
   * and nothing folds it.
   */
  readonly fragments?: readonly string[]
  /** Absent means `always`, which is the ordinary case rather than a gap. */
  readonly preconditions?: readonly Precondition[]
}

/** The two fields of a runner link that decide whether a role is left to resolve. */
export interface RoleLink {
  readonly role?: string | undefined
  readonly model?: string | undefined
}

/**
 * why a runner link, or a chain of them, cannot start, or
 * null. `where` names the field for the message: `agent` on a queue row,
 * `taskAgents.byClass.code` in the instance config.
 *
 * A link may name a `role` in place of a `model`, for an arm to resolve at
 * start. Nothing in Positronic resolves one: the daemon passes no arm adapters
 * to the start path. Such a link would start on the table default's model, or
 * on none, which the Claude adapter sends as no `--model`. So a link that names
 * a role and no model is refused, with the link it is, before it can start.
 */
export const roleLinkWhy = (
  agent: RoleLink | readonly RoleLink[] | null | undefined,
  where = 'agent',
): string | null => {
  if (agent === undefined || agent === null) return null
  const links: readonly RoleLink[] = Array.isArray(agent) ? agent : [agent as RoleLink]
  for (const [at, link] of links.entries()) {
    if (link.role === undefined || link.model !== undefined) continue
    const field = Array.isArray(agent) ? `${where}[${at}]` : where
    return `${field}.role ${JSON.stringify(link.role)} names no model, and nothing resolves a role to a model at start`
  }
  return null
}

/**
 * The instance config's `taskAgents` table: the first
 * link, default or by class, that names a role and no model, or null. The
 * instance config declares no arms, so a role there has nothing to resolve it.
 */
export const taskAgentsRoleWhy = (
  table: {
    readonly default?: RoleLink | undefined
    readonly byClass?: Readonly<Record<string, RoleLink | readonly RoleLink[]>> | undefined
  } | null | undefined,
): string | null => {
  if (table === undefined || table === null) return null
  const fromDefault = roleLinkWhy(table.default, 'taskAgents.default')
  if (fromDefault !== null) return fromDefault
  for (const [name, entry] of Object.entries(table.byClass ?? {})) {
    const why = roleLinkWhy(entry, `taskAgents.byClass.${name}`)
    if (why !== null) return why
  }
  return null
}

/**
 * The per-row checks a queue reader must apply after decoding its file. Keep
 * them in the pure core so a CLI check, the adopted queue loader and the
 * weekly planner cannot drift.
 *
 * `agentRepo` is given only for a row an adopted instance's old engine wrote,
 * and it brings that engine's ownership rule with it (core `task-cwd.ts`): the
 * lock or project is checked only when the row starts in the instance folder
 * itself, and refuses there when it names another repo. A row in any other
 * folder, such as a worktree, may take any lock: the old engine's lock is a
 * free name that serializes rows, and 102 of 141 staged rows in the first
 * adopted instance lock a name that is not their folder's (4 December).
 */
export const queueRowLoadWhy = (
  task: {
    readonly id: string
    readonly cwd?: string | null | undefined
    readonly lock: string | null
    readonly project?: string | null | undefined
    readonly agent?: RoleLink | readonly RoleLink[] | null | undefined
  },
  agentRepo?: string,
): string | null => {
  const badName = whyNotAnAgentName(task.id)
  if (badName !== null) return badName
  if (task.cwd === undefined || task.cwd === null) return 'task cwd is required'

  // A non-null lock names the repo the row reaches; project is the fallback.
  // A mismatched cwd would start that work in a different repository. A lock
  // that starts `resource:` names a resource, not a repo, so project decides
  //.
  const repoLock = task.lock !== null && !isResourceLock(task.lock) ? task.lock : null
  const target = repoLock ?? task.project
  if (target !== undefined && target !== null) {
    const cwd = trimPath(String(task.cwd))
    const cwdRepo = cwd.slice(cwd.lastIndexOf('/') + 1)
    // An adopted row outside the instance folder may take any lock, but it
    // still meets the role-link check below.
    if ((agentRepo === undefined || cwd === trimPath(agentRepo)) && cwdRepo !== target) {
      return `foreignTarget: cwd resolves to ${cwdRepo || '(no repository)'} but ${repoLock === null ? 'project' : 'lock'} names ${target}`
    }
  }
  return roleLinkWhy(task.agent)
}

const trimPath = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '')

/** A row lock with this prefix names a shared resource, such as a GPU, rather than a repository. */
export const RESOURCE_LOCK_PREFIX = 'resource:'

export const isResourceLock = (lock: string): boolean => lock.startsWith(RESOURCE_LOCK_PREFIX)

const ALWAYS: readonly Precondition[] = [{ kind: 'always' }]

export const preconditionsOf = (task: Task): readonly Precondition[] =>
  task.preconditions ?? ALWAYS

/**
 * **The name of the task whose liveness marker a `file-exists` waits on, or
 * `null`.**
 *
 * A marker names its writer only by convention — `var/liveness/<task>.json` —
 * so this reads that convention and nothing wider. A glob of any other shape
 * waits on the world, and nothing in the run can say who writes it. The name
 * comes back as the glob spelled it rather than as a `TaskId`, so a glob that
 * is no valid id is simply a name no task has.
 */
export const livenessWriterOf = (precondition: Precondition): string | null => {
  if (precondition.kind !== 'file-exists') return null
  const match = /^var\/liveness\/([^/]+)\.json$/.exec(precondition.glob)
  return match?.[1] ?? null
}

/** A row not yet started, as far as its waits go. A `Task` and a queue-file row both fit. */
export type WaitingRow = {
  readonly id: string
  readonly preconditions?: readonly (
    | { readonly kind: 'always' | 'signal' }
    | { readonly kind: 'after' | 'after-pass'; readonly tasks: readonly string[] }
    | { readonly kind: 'file-exists'; readonly glob: string }
  )[] | undefined
}

/** One wait that can never clear. `waitsOn` is `cycle`, or the marker nothing writes. */
export type QueueWaitRefusal = { readonly row: string; readonly waitsOn: string; readonly why: string }

/**
 * **The waits among `rows` that can never clear**, one per row in a ring of
 * waits and one per marker nothing writes.
 *
 * A row waits on another through an `after` that names it, or through its
 * liveness marker. An `after` naming a row outside `rows` is left alone, since
 * that row may have run already. `underway` names rows that have started and
 * not ended, so they may still write their marker; `present` holds the marker
 * globs already met. A glob with a `*` in its writer names no one row, so it
 * waits on the world.
 */
export const queueWaitRefusals = (
  rows: readonly WaitingRow[],
  run: { readonly underway?: ReadonlySet<string>; readonly present?: ReadonlySet<string> } = {},
): readonly QueueWaitRefusal[] => {
  const markersOf = (row: WaitingRow): readonly { readonly glob: string; readonly writer: string }[] =>
    (row.preconditions ?? []).flatMap((p) => {
      if (p.kind !== 'file-exists' || run.present?.has(p.glob) === true) return []
      const writer = livenessWriterOf({ kind: 'file-exists', glob: p.glob })
      return writer === null || writer.includes('*') ? [] : [{ glob: p.glob, writer }]
    })
  const waits = new Map(rows.map((row) => [row.id, [
    ...(row.preconditions ?? []).flatMap((p) => (p.kind === 'after' || p.kind === 'after-pass' ? p.tasks : [])),
    ...markersOf(row).map((marker) => marker.writer),
  ]]))

  const ringFrom = (start: string): readonly string[] | null => {
    const seen = new Set<string>()
    const walk = (path: readonly string[]): readonly string[] | null => {
      for (const next of waits.get(path.at(-1) ?? start) ?? []) {
        if (next === start) return [...path, start]
        if (!waits.has(next) || seen.has(next)) continue
        seen.add(next)
        const ring = walk([...path, next])
        if (ring !== null) return ring
      }
      return null
    }
    return walk([start])
  }

  return rows.flatMap((row) => {
    const ring = ringFrom(row.id)
    if (ring !== null) {
      return [{ row: row.id, waitsOn: 'cycle', why: `waits in a cycle (${ring.join(' -> ')}), so it can never start` }]
    }
    return markersOf(row)
      .filter(({ writer }) => !waits.has(writer) && run.underway?.has(writer) !== true)
      .map(({ glob }) => ({ row: row.id, waitsOn: glob, why: `waits on ${glob}, which no row writes` }))
  })
}

/**
 * **Where a brief really is, decided in one place so the two halves cannot
 * drift apart again.**
 *
 * The core told a task agent one thing about its brief and `doctor` resolved
 * the same string as another. `TASK_BRIEF` said the path was *"relative to the
 * repository you are already in"*, and since `cwd` landed on 5 September the
 * repository an agent is already in is `task.cwd`. `doctor` joined it to the
 * agent repo. For a row whose `cwd` is another repository those are two
 * different trees, and every such row was told to look in the one its brief is
 * not in. `template-takes-the-harness-fixes` reported exactly that on
 * 10 September — the wrong tree, at the start of its run — and found the brief
 * anyway, which is why six cross-repo rows the same night reported nothing.
 *
 * **The agent repo is right and the sentence is what moves.** Resolving against
 * the cwd is the better world and not this one: `QueueEntryS` refuses a row
 * without *"the path, relative to the agent repo"*, `Task.brief` says the same
 * two lines above, and every row on disk is written against it. A repository
 * that carried its own briefs would be a change to how every row is written.
 *
 * So the prompt stops naming a base and names the whole path. A brief an agent
 * can open from wherever it happens to be standing needs no rule about where
 * it is standing, which is the half of this that cannot go stale again — `cwd`
 * moved the agent once and can move it again.
 *
 * A brief already written absolute is already resolved, and joining it to
 * anything would break it. String work rather than `node:path`, because the
 * core imports no built-in — `purity.test.ts`.
 */
export const briefPathIn = (repo: AbsPath, brief: string): AbsPath =>
  brief.startsWith('/')
    ? absPath(brief)
    : absPath(`${String(repo).replace(/\/+$/, '')}/${brief}`)

/**
 * §5.5. A running task is not editable, because that is a race with an agent
 * already holding the work. The type says so rather than a comment: no
 * mutation below takes anything but a pending task.
 */
export type QueuedTask =
  | { readonly kind: 'pending'; readonly task: Task }
  | {
      readonly kind: 'running'
      readonly task: Task
      readonly pane: PaneId
      readonly since: Instant
    }
  | { readonly kind: 'resolved'; readonly task: Task; readonly completion: Completion }

export type TaskPatch = {
  readonly budget?: Dollars
  readonly minutes?: Duration
  readonly planMinutes?: Duration | null
  readonly lock?: LockId | null
  /** So a row queued against the wrong directory is fixable without dropping it. */
  readonly cwd?: AbsPath
  readonly preconditions?: readonly Precondition[]
  /**
   * **The rest of a waiting row, so every field the file can say reaches the
   * run.** An amend carried the five above and nothing else, so a waiting row
   * whose `pools` changed was not an edit at all and started as it was first
   * read. That was the 22 September fix — *"i didnt tell you to use codex
   * tonight"* — which could not land on a night already running.
   *
   * `null` takes an optional field off the row, the way `lock: null` lets a
   * lock go; absent leaves it as it was. `brief` is required on a `Task`, so it
   * has no `null`. An amend written before these fields carries none of them,
   * and nothing folds it differently, so replay is unaffected.
   */
  readonly brief?: string
  readonly project?: string | null
  readonly class?: string | null
  readonly workKind?: string | null
  readonly authorModel?: string | null
  readonly largeOutput?: boolean | null
  readonly paths?: readonly string[] | null
  readonly routingOverride?: RoutingOverride | null
  readonly agent?: TaskAgentConfig | readonly TaskAgentConfig[] | null
  readonly pools?: readonly string[] | null
  readonly fragments?: readonly string[] | null
}

/**
 * The source an edit the queue file asked for is logged under. It lives here
 * rather than only in the daemon because `reduce` folds those edits into
 * `RunState.fileQueue`, and it has to know which ones they are.
 */
export const QUEUE_FILE_SOURCE: SourceId = sourceId('queue-file')

/**
 * **The minutes a row is planned on**: its plan when the row gives one,
 * otherwise its backstop. Deadline fit and window fit read this; completion
 * never does, so `minutes` stays the backstop.
 */
export const plannedMinutes = (task: Task): Duration => task.planMinutes ?? task.minutes

/**
 * **The one rule for whether a row may start under a cutoff**: its planned minutes
 * end at or before it. `decide` and the daemon's admission gate both ask this, so a
 * route that proposes its own starts meets the same rule. `null` is no cutoff.
 */
export const finishesBy = (task: Task, now: Instant, deadline: Instant | null): boolean =>
  deadline === null || !isAfter(addTo(now, plannedMinutes(task)), deadline)
/** The run's order with `id` moved to where the files have it: ahead of the next waiting row, or first. */
export function orderWith(ids: readonly string[], waiting: ReadonlySet<string>, id: string, following: readonly string[], top: boolean): string[] {
  const others = ids.filter((other) => other !== id)
  const next = top ? others.find((other) => waiting.has(other)) : following.find((other) => waiting.has(other) && others.includes(other))
  return others.toSpliced(next === undefined ? others.length : others.indexOf(next), 0, id)
}

export type QueueEdit =
  | { readonly kind: 'add'; readonly task: Task; readonly origin: Origin }
  | {
      readonly kind: 'amend'
      readonly task: TaskId
      readonly patch: TaskPatch
      readonly origin: Origin
    }
  | {
      readonly kind: 'drop'
      readonly task: TaskId
      readonly why: string
      readonly origin: Origin
    }
  | { readonly kind: 'reorder'; readonly order: readonly TaskId[]; readonly origin: Origin }

/**
 * The daemon validates her commands and may reject one, the way a compiler
 * rejects code. That is what keeps a bad call from corrupting a run, and it is
 * the only place the relationship inverts (§6.4).
 */
export type QueueEditOutcome =
  | { readonly kind: 'applied'; readonly queue: readonly QueuedTask[] }
  | { readonly kind: 'rejected'; readonly why: QueueEditRejection; readonly detail: string }

export const QUEUE_EDIT_REJECTIONS = [
  'already-running',
  'already-resolved',
  'not-queued',
  'already-queued',
  'order-does-not-cover-the-queue',
  'role-without-model',
  'wait-never-clears',
] as const
export type QueueEditRejection = (typeof QUEUE_EDIT_REJECTIONS)[number]

const idOf = (q: QueuedTask): TaskId => q.task.id

const find = (queue: readonly QueuedTask[], task: TaskId): QueuedTask | undefined =>
  queue.find((q) => idOf(q) === task)

const reject = (why: QueueEditRejection, detail: string): QueueEditOutcome => ({
  kind: 'rejected',
  why,
  detail,
})

/** A field the patch leaves alone, sets, or takes off with `null`. */
const kept = <T>(had: T | undefined, change: T | null | undefined): T | undefined =>
  change === undefined ? had : (change ?? undefined)

function patched(task: Task, patch: TaskPatch): Task {
  const { project, class: klass, workKind, authorModel, largeOutput, paths, routingOverride, agent, pools, fragments, planMinutes, ...rest } =
    task
  const pm = kept(planMinutes, patch.planMinutes)
  const p = kept(project, patch.project)
  const c = kept(klass, patch.class)
  const w = kept(workKind, patch.workKind)
  const am = kept(authorModel, patch.authorModel)
  const lo = kept(largeOutput, patch.largeOutput)
  const pa = kept(paths, patch.paths)
  const r = kept(routingOverride, patch.routingOverride)
  const a = kept(agent, patch.agent)
  const pl = kept(pools, patch.pools)
  const f = kept(fragments, patch.fragments)
  return {
    ...rest,
    ...(patch.budget === undefined ? {} : { budget: patch.budget }),
    ...(patch.minutes === undefined ? {} : { minutes: patch.minutes }),
    ...(pm === undefined ? {} : { planMinutes: pm }),
    ...(patch.lock === undefined ? {} : { lock: patch.lock }),
    ...(patch.cwd === undefined ? {} : { cwd: patch.cwd }),
    ...(patch.preconditions === undefined ? {} : { preconditions: patch.preconditions }),
    ...(patch.brief === undefined ? {} : { brief: patch.brief }),
    ...(p === undefined ? {} : { project: p }),
    ...(c === undefined ? {} : { class: c }),
    ...(w === undefined ? {} : { workKind: w }),
    ...(am === undefined ? {} : { authorModel: am }),
    ...(lo === undefined ? {} : { largeOutput: lo }),
    ...(pa === undefined ? {} : { paths: pa }),
    ...(r === undefined ? {} : { routingOverride: r }),
    ...(a === undefined ? {} : { agent: a }),
    ...(pl === undefined ? {} : { pools: pl }),
    ...(f === undefined ? {} : { fragments: f }),
  }
}

/**
 * **What the queue file said after one of its own edits** — applied or not.
 *
 * `RunState.fileQueue` is the baseline the daemon diffs the file against, so
 * it follows the file rather than the run: a refused edit still records what
 * the file now says, which is what stops the same refusal being proposed on
 * every tick.
 *
 * A `reorder` names the whole run, and the file may not name every row of it,
 * so the rows both name trade places in the order the edit gives and the rest
 * keep theirs. Before 24 September the file never proposed one and this moved
 * nothing; a line written then is a reorder from the control folder, which never
 * reaches here, so replay is unaffected.
 */
export function fileQueueAfter(fileQueue: readonly Task[], edit: QueueEdit): readonly Task[] {
  switch (edit.kind) {
    case 'add':
      return [...fileQueue.filter((t) => t.id !== edit.task.id), edit.task]
    case 'amend':
      return fileQueue.map((t) => (t.id === edit.task ? patched(t, edit.patch) : t))
    case 'drop':
      return fileQueue.filter((t) => t.id !== edit.task)
    case 'reorder': {
      const rank = new Map(edit.order.map((id, i) => [id, i]))
      const theirs = fileQueue
        .filter((t) => rank.has(t.id))
        .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
      let next = 0
      return fileQueue.map((t) => (rank.has(t.id) ? (theirs[next++] ?? t) : t))
    }
    default: {
      const never: never = edit
      return never
    }
  }
}

/**
 * His constraint, and it is the right one: *"add things or even modify things
 * that haven't yet been picked up, within reason."*
 */
export function applyEdit(queue: readonly QueuedTask[], edit: QueueEdit): QueueEditOutcome {
  switch (edit.kind) {
    case 'add': {
      if (find(queue, edit.task.id) !== undefined) {
        return reject('already-queued', edit.task.id)
      }
      // A control-file row meets the same role-link rule as a row read from a queue file.
      const roleWhy = roleLinkWhy(edit.task.agent)
      if (roleWhy !== null) return reject('role-without-model', roleWhy)
      return { kind: 'applied', queue: [...queue, { kind: 'pending', task: edit.task }] }
    }

    case 'amend': {
      const found = find(queue, edit.task)
      if (found === undefined) return reject('not-queued', edit.task)
      if (found.kind === 'running') return reject('already-running', edit.task)
      if (found.kind === 'resolved') return reject('already-resolved', edit.task)
      const amended = patched(found.task, edit.patch)
      const roleWhy = roleLinkWhy(amended.agent)
      if (roleWhy !== null) return reject('role-without-model', roleWhy)
      return {
        kind: 'applied',
        queue: queue.map((q) => (q.kind === 'pending' && idOf(q) === edit.task ? { kind: 'pending', task: amended } : q)),
      }
    }

    case 'drop': {
      const found = find(queue, edit.task)
      if (found === undefined) return reject('not-queued', edit.task)
      if (found.kind === 'running') return reject('already-running', edit.task)
      if (found.kind === 'resolved') return reject('already-resolved', edit.task)
      return { kind: 'applied', queue: queue.filter((q) => idOf(q) !== edit.task) }
    }

    case 'reorder': {
      if (edit.order.length !== queue.length || new Set(edit.order).size !== edit.order.length) {
        return reject(
          'order-does-not-cover-the-queue',
          `${edit.order.length} of ${queue.length}`,
        )
      }
      const ordered: QueuedTask[] = []
      for (const id of edit.order) {
        const found = find(queue, id)
        if (found === undefined) return reject('not-queued', id)
        ordered.push(found)
      }
      return { kind: 'applied', queue: ordered }
    }

    default: {
      const never: never = edit
      return never
    }
  }
}

export type ExternalEvent = {
  readonly source: SourceId
  readonly at: Instant
  readonly kind: string
  readonly payload: JsonValue
}

/**
 * Structural equality over `JsonValue`. `===` is wrong here because a matcher
 * arrives from a config file or a control file and its `equals` is a fresh
 * object every time it is parsed, so an object or array comparison would never
 * hold. Key order is not significant; a JSON object is a map.
 */
type JsonObject = { readonly [key: string]: JsonValue }
type JsonArray = readonly JsonValue[]

/**
 * `Array.isArray` widens a `readonly JsonValue[]` to `any[]`, which is a lint
 * error in this package and rightly so. These two guards keep the element type
 * rather than throwing it away.
 */
const isJsonArray = (v: JsonValue): v is JsonArray => Array.isArray(v)

const isJsonObject = (v: JsonValue): v is JsonObject =>
  typeof v === 'object' && v !== null && !isJsonArray(v)

function sameJson(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true
  if (isJsonArray(a) || isJsonArray(b)) {
    if (!isJsonArray(a) || !isJsonArray(b) || a.length !== b.length) return false
    return a.every((item, i) => {
      const other = b[i]
      return other !== undefined && sameJson(item, other)
    })
  }
  if (!isJsonObject(a) || !isJsonObject(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => {
    const left = a[k]
    const right = b[k]
    return left !== undefined && right !== undefined && sameJson(left, right)
  })
}

/** A payload that is not an object holds no fields, which is a miss and never a throw. */
const fieldOf = (payload: JsonValue, field: string): JsonValue | undefined =>
  isJsonObject(payload) ? payload[field] : undefined

export function matches(m: Matcher, e: ExternalEvent): boolean {
  switch (m.kind) {
    case 'any':
      return true
    case 'event-kind':
      return e.kind === m.is
    case 'field': {
      const found = fieldOf(e.payload, m.field)
      return found === undefined ? false : sameJson(found, m.equals)
    }
    /**
     * Empty is true, the way an empty conjunction is. A precondition that
     * names no condition is `always`, and `Precondition.always` is how that is
     * said — so an empty `all` is a caller mistake and not a trap: it behaves
     * as the thing it literally means.
     */
    case 'all':
      return m.of.every((inner) => matches(inner, e))
    default: {
      const never: never = m
      return never
    }
  }
}
