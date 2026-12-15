/**
 * **Which old workspaces a run closes before it dispatches anything.**
 *
 * On 17 September at 12:28 AM the Mac ran out of memory and reset. The jetsam
 * report counted 61 `node` processes holding 32.1 GB of a 48 GB machine, and
 * herdr listed 43 workspaces, the oldest about 270 hours old by the run logs.
 * They were Claude Code sessions from days of runs that nothing had closed:
 * `retire` closes the pane of a task this run started and finished, and
 * nothing closed the rest — a helper, an adopted pane, a run that was killed,
 * a pane a person opened by hand.
 *
 * So every run, in every lane, closes each workspace older than the limit
 * before its first dispatch, except the ones below. This file is the rule and
 * nothing else; the log scan is the workspace adapter's and the closing is the
 * daemon's.
 *
 * **herdr keeps no creation time** for a workspace, tab, pane or agent — `herdr
 * api snapshot` carries none. A terminal id does encode one, but a herdr that
 * restores its sessions mints new terminal ids, so after the reset every pane
 * read as minutes old. Two things are left, and both give a lower bound on
 * age, which is the safe side to err on:
 *
 * - **`logged`** — the earliest event in any of this assistant's run logs that
 *   names a pane in the workspace. The pane existed then, so it is at least
 *   that old.
 * - **`id-order`** — herdr mints workspace ids in creation order: a shorter id
 *   first, then `0-9` before `A-Z` (`w1 < wC < wE3 < wEN < … < wRY`), checked
 *   against `task.started` times in the logs. A workspace with no logged event
 *   is at least as old as the oldest-logged workspace whose id sorts after it.
 *
 * Of the 46 workspaces herdr listed twenty minutes after the reset, 42 had no
 * logged event at all — the assistant or a person opened them — so `id-order`
 * is the basis that does most of the work.
 *
 * **Both bounds key on an id, and herdr does not keep its ids in order.** On
 * 22 September at 7:03 PM a claim closed `w02` to `w07` as 29 days old by
 * `id-order`. They were hours old: herdr had minted them after `wZJ`, and a
 * `w0…` id sorts before every `wZ…` one, so each inherited the age of the
 * oldest logged workspace in the list. Three held agents that had finished by
 * luck, and one this rule was about to close again was the pane fixing it.
 *
 * So a third basis caps the other two:
 *
 * - **`terminal`** — the oldest pane in the workspace, from the clock herdr
 *   writes into every `terminal_id` when it mints one. It is minted per pane,
 *   so no reused or reordered workspace id reaches it. When herdr dates any
 *   pane in a workspace, the workspace is never older than that.
 *
 * A herdr that restores its sessions mints new terminal ids, so after a restore
 * every workspace reads young and nothing is closed for `olderThan`. That is
 * the safe side, and what costs memory is the process, which is new too.
 *
 * **Never by label or name.** Age and the exceptions decide; a label is carried
 * only so the log line can be read.
 */

import type { AgentLifecycle } from './agent.js'
import { isHelperName } from './agent.js'
import type { AgentName, Duration, Instant } from './primitives.js'
import { duration, instant } from './primitives.js'

/** One agent in a live workspace. `unclassified` is herdr's `unknown`. */
export type WorkspaceAgent = {
  readonly name: string | null
  readonly lifecycle: AgentLifecycle | 'unclassified'
}

/** A workspace herdr lists, with the agents in its panes. */
export type LiveWorkspace = {
  readonly id: string
  readonly label: string
  readonly agents: readonly WorkspaceAgent[]
  /**
   * When the oldest pane in it was created, read off its `terminal_id`. Absent
   * or `null` when the harness cannot date one — a fake, or a pane whose id
   * carries no clock — and the age then falls back to the logs and id order
   * as it did before this field existed.
   */
  readonly bornAt?: Instant | null
}

/** Which lower bound an age was read from. */
export type WorkspaceAgeBasis = 'logged' | 'id-order' | 'terminal'

/**
 * Why an old workspace was left open.
 *
 * - `the-assistant` — it holds `agent.name`. The daemon did not open that pane
 *   and a person may be mid-sentence in it.
 * - `agent-working`, `agent-blocked` — whatever its age, something in it is
 *   doing work or waiting on an answer.
 * - `live-task` — a task that a run still holding its claim started or
 *   adopted, and nothing has finished, abandoned or retired.
 * - `task-unresolved` — an agent in it answers to a name, and no sentinel for
 *   that name is on disk and no log ends a task by it. A task id is an agent
 *   name, so a named agent is a task, and §5.2 makes the sentinel the only
 *   evidence it finished. How long it has been quiet says nothing: an agent
 *   waiting out a provider's rate-limit window paints nothing and reads `idle`
 *   or `done`, exactly like one that is finished. The assistant's helpers are
 *   not tasks and write no sentinel, so they are not held by this.
 * - `closed-this-run` — this run already logged `workspace.closed` for the id.
 *   A replay after a crash does not close it twice; herdr still listing it
 *   means the id is not the workspace that was closed.
 * - `close-refused` — herdr refused the close. `detail` says what it said.
 */
export type WorkspaceKeptWhy =
  | 'the-assistant'
  | 'agent-working'
  | 'agent-blocked'
  | 'live-task'
  | 'task-unresolved'
  | 'closed-this-run'
  | 'close-refused'

/**
 * What the run logs say about panes, read once at the claim.
 *
 * `firstNamed` is keyed by workspace id and holds the earliest `at` of any
 * event naming a pane in it, across every run. `live` holds the workspaces of
 * tasks still running in a run whose claim is held. `closed` holds the
 * workspaces this run has already logged as closed. `ended` holds every task
 * id that has a sentinel on disk, read or archived, or that any run log ends
 * with `sentinel.seen`, `task.abandoned` or `agent.retired`.
 */
export type PaneHistory = {
  readonly firstNamed: ReadonlyMap<string, Instant>
  readonly live: ReadonlySet<string>
  readonly closed: ReadonlySet<string>
  readonly ended: ReadonlySet<string>
}

export const NO_PANE_HISTORY: PaneHistory = {
  firstNamed: new Map(),
  live: new Set(),
  closed: new Set(),
  ended: new Set(),
}

export type SweepVerdict =
  | {
      readonly kind: 'close'
      readonly workspace: string
      readonly label: string
      readonly age: Duration
      readonly basis: WorkspaceAgeBasis
    }
  | {
      readonly kind: 'keep'
      readonly workspace: string
      readonly label: string
      readonly age: Duration
      readonly basis: WorkspaceAgeBasis
      readonly why: Exclude<WorkspaceKeptWhy, 'close-refused'>
    }

export type SweepInput = {
  readonly now: Instant
  readonly olderThan: Duration
  readonly assistant: AgentName
  readonly workspaces: readonly LiveWorkspace[]
  readonly history: PaneHistory
}

/** The default limit, in hours. `herdr.closeWorkspacesOlderThanHours` in the config. */
export const CLOSE_WORKSPACES_OLDER_THAN_HOURS = 48

/**
 * herdr's creation order over two workspace ids: the shorter id first, then
 * code-unit order, which puts `0-9` before `A-Z`.
 */
export function compareWorkspaceIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length
  return a < b ? -1 : a > b ? 1 : 0
}

/** `wRY:p1` → `wRY`. Null for anything that is not `<workspace>:<pane>`. */
export function workspaceOfPane(pane: string): string | null {
  const cut = pane.indexOf(':')
  return cut > 0 ? pane.slice(0, cut) : null
}

/**
 * A verdict for every listed workspace older than the limit, in herdr's
 * creation order. A workspace that is younger, or whose age nothing proves,
 * gets no verdict and no log line.
 */
export function sweepWorkspaces(input: SweepInput): readonly SweepVerdict[] {
  const logged = [...input.history.firstNamed].map(
    ([id, at]) => [id, ageAt(input.now, at)] as const,
  )

  const verdicts: SweepVerdict[] = []
  const ordered = [...input.workspaces].sort((a, b) => compareWorkspaceIds(a.id, b.id))

  for (const ws of ordered) {
    const aged = cappedByTerminal(ageOf(ws.id, logged), ws.bornAt, input.now)
    if (aged === null || aged.age < input.olderThan) continue

    const said = { workspace: ws.id, label: ws.label, age: aged.age, basis: aged.basis }
    const why = keptWhy(ws, input)
    verdicts.push(why === null ? { kind: 'close', ...said } : { kind: 'keep', ...said, why })
  }
  return verdicts
}

function keptWhy(
  ws: LiveWorkspace,
  input: SweepInput,
): Exclude<WorkspaceKeptWhy, 'close-refused'> | null {
  if (ws.agents.some((a) => a.name === String(input.assistant))) return 'the-assistant'
  if (ws.agents.some((a) => a.lifecycle === 'working')) return 'agent-working'
  if (ws.agents.some((a) => a.lifecycle === 'blocked')) return 'agent-blocked'
  if (input.history.live.has(ws.id)) return 'live-task'
  if (ws.agents.some((a) => unresolved(a, input))) return 'task-unresolved'
  if (input.history.closed.has(ws.id)) return 'closed-this-run'
  return null
}

/**
 * `logged` when the logs name the workspace, and only then; `id-order`
 * otherwise, from the oldest logged workspace whose id sorts after this one.
 */
function ageOf(
  id: string,
  logged: readonly (readonly [string, Duration])[],
): { readonly age: Duration; readonly basis: WorkspaceAgeBasis } | null {
  const own = logged.find(([other]) => other === id)
  if (own !== undefined) return { age: own[1], basis: 'logged' }

  let oldest: Duration | null = null
  for (const [other, age] of logged) {
    if (compareWorkspaceIds(id, other) >= 0) continue
    if (oldest === null || age > oldest) oldest = age
  }
  return oldest === null ? null : { age: oldest, basis: 'id-order' }
}

/**
 * The terminal age, when herdr dated a pane and an id-keyed bound would say
 * the workspace is older. A younger id-keyed bound stands: it is a true lower
 * bound too, only a looser one. A workspace no log dates is aged by its
 * terminal alone.
 */
function cappedByTerminal(
  aged: { readonly age: Duration; readonly basis: WorkspaceAgeBasis } | null,
  bornAt: Instant | null | undefined,
  now: Instant,
): { readonly age: Duration; readonly basis: WorkspaceAgeBasis } | null {
  if (bornAt === undefined || bornAt === null) return aged
  const age = ageAt(now, bornAt)
  if (aged !== null && aged.age <= age) return aged
  return { age, basis: 'terminal' }
}

const unresolved = (agent: WorkspaceAgent, input: SweepInput): boolean =>
  agent.name !== null &&
  !isHelperName(input.assistant, agent.name) &&
  !input.history.ended.has(agent.name)

const ageAt = (now: Instant, at: Instant): Duration => duration(Math.max(0, now - at))

/* ------------------------------------------------------ the logs, folded -- */

/**
 * One run's log, as the adapter read it: the run id, whether a live process
 * holds its claim, and the lines that carried one of `PANE_HISTORY_MARKS`,
 * parsed.
 */
export type RunLogRead = {
  readonly run: string
  readonly held: boolean
  readonly events: readonly unknown[]
}

/**
 * The substrings a log line must carry to matter here. The logs on the machine
 * that reset held 123 MB, nearly all of it window readings, so the adapter
 * tests each raw line for one of these before it parses anything. A log is
 * written by `JSON.stringify`, so there is no space after a colon.
 */
export const PANE_HISTORY_MARKS: readonly string[] = [
  '"pane":"',
  '"kind":"task.started"',
  '"kind":"task.adopted"',
  '"kind":"sentinel.seen"',
  '"kind":"task.abandoned"',
  '"kind":"agent.retired"',
  '"kind":"workspace.closed"',
]

/**
 * Every run's log → what `sweepWorkspaces` needs to know.
 *
 * **Any field called `pane`, at any depth, dates its workspace.** `task.started`
 * and `task.adopted` carry one, and so do `block.ignored`, an `adopt` inside
 * `recovery.accepted` and a `pane` slot on `prompt.sent`. Each proves the pane
 * existed at that `at`, so reading them all can only make an age truer, and an
 * event added later that names a pane counts without an edit here.
 *
 * **A live task is `running` as `reduce` folds it** — started or adopted, and
 * not yet ended by a sentinel, an abandon or a retirement — **in a run whose
 * claim a live process holds.** A run that was killed keeps its tasks in
 * `running` for ever, since nothing folds that run again, and counting them
 * would keep their panes open for ever too.
 *
 * `sentinels` are the task ids with a sentinel file on disk, which the adapter
 * reads beside the logs: a task the assistant dispatched by hand has no run log
 * at all, and its sentinel is the only record that it ended.
 */
export function paneHistoryOf(
  logs: readonly RunLogRead[],
  thisRun: string,
  sentinels: readonly string[] = [],
): PaneHistory {
  const firstNamed = new Map<string, Instant>()
  const live = new Set<string>()
  const closed = new Set<string>()
  const ended = new Set<string>(sentinels)

  for (const log of logs) {
    const running = new Map<string, string>()

    for (const raw of log.events) {
      const event = recordOf(raw)
      if (event === null) continue
      const at = event['at']
      const kind = event['kind']
      if (typeof at !== 'number' || !Number.isInteger(at) || typeof kind !== 'string') continue

      for (const pane of panesIn(event)) {
        const ws = workspaceOfPane(pane)
        if (ws === null) continue
        const seen = firstNamed.get(ws)
        if (seen === undefined || at < seen) firstNamed.set(ws, instant(at))
      }

      const task = event['task']
      const pane = event['pane']
      if ((kind === 'task.started' || kind === 'task.adopted') && typeof task === 'string') {
        const ws = typeof pane === 'string' ? workspaceOfPane(pane) : null
        if (ws !== null) running.set(task, ws)
      } else if (
        (kind === 'sentinel.seen' || kind === 'task.abandoned' || kind === 'task.limit_requeued' || kind === 'agent.retired') &&
        typeof task === 'string'
      ) {
        running.delete(task)
        ended.add(task)
      } else if (kind === 'workspace.closed' && log.run === thisRun) {
        const ws = event['workspace']
        if (typeof ws === 'string') closed.add(ws)
      }
    }

    if (log.held || log.run === thisRun) for (const ws of running.values()) live.add(ws)
  }

  return { firstNamed, live, closed, ended }
}

const recordOf = (v: unknown): Readonly<Record<string, unknown>> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? /** Narrowed to a non-null non-array object; the index signature is what no guard can express. */
      (v as Readonly<Record<string, unknown>>)
    : null

function panesIn(v: unknown): readonly string[] {
  if (Array.isArray(v)) return v.flatMap(panesIn)
  const o = recordOf(v)
  if (o === null) return []
  return Object.entries(o).flatMap(([key, value]) =>
    key === 'pane' && typeof value === 'string' ? [value] : panesIn(value),
  )
}
