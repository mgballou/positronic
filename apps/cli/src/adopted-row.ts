import { queueRowLoadWhy } from '@positronic/deciding'
import { QueueRowSchema } from '@positronic/records'
import type { QueueRow } from '@positronic/records'

/**
 * One row an adopted instance's old engine wrote, mapped onto a Positronic `QueueRow`.
 *
 * The daemon's queue loader starts rows through this, and `adopt --dry-run` passes every
 * queued row through it too, so a row the daemon would refuse is named before the switch
 * and not at 20:30 (the dry run listed 22 rows as queued and the
 * daemon refused 19 of them).
 *
 * The old engine's conventions it keeps:
 *
 * - `cwd` may start `~` or `~/`, which means the instance owner's home, as core's
 *   `expandHome` read it. 13 of 16 morning rows were written that way.
 * - A precondition may carry a `why` note for the reader. It decides nothing and is
 *   dropped. 44 of 141 staged rows carry one.
 * - A lock is checked against the row's folder only when the row starts in the instance
 *   folder itself (`queueRowLoadWhy` with `agentRepo`), as core's `task-cwd.ts` did.
 */
export type AdoptedRowContext = {
  /** The instance folder, which the old engine called the agent repo. */
  readonly folder: string
  /** The home a `~` in a row's `cwd` stands for. */
  readonly home: string
  /** Tasks the old engine finished before this run: an `after` on one of them is already met. */
  readonly done: ReadonlySet<string>
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** `~` and `~/rest` mean the home folder, as core's `expandHome` read them; any other value is left as written. */
export const expandHome = (raw: unknown, home: string): unknown => {
  if (raw === '~') return home
  return typeof raw === 'string' && raw.startsWith('~/') ? `${home.replace(/\/+$/, '')}${raw.slice(1)}` : raw
}

const precondition = (entry: unknown, done: ReadonlySet<string>): unknown[] => {
  const condition = record(entry)
  if (condition === undefined) return [entry]
  const { why: _note, ...rest } = condition
  void _note
  if (rest['kind'] !== 'after' || !Array.isArray(rest['tasks'])) return [rest]
  // A predecessor the old engine finished before this run has no sentinel here to wait on.
  const tasks = rest['tasks'].filter((task: unknown) => typeof task !== 'string' || !done.has(task))
  return tasks.length === 0 ? [] : [{ ...rest, tasks }]
}

/**
 * Map one legacy row onto a `QueueRow` candidate. Fields with a home: `name` (id), `brief`,
 * `cwd`, `lock`, `plan_minutes` (planMinutes), `budget_minutes` (minutes), `cost_budget`
 * (budget, dollars; 0 when absent), `project`, `class`, `work_kind` (workKind) and `author_model`
 * (authorModel) for a filed review, `large_output` (largeOutput), `fragments`, `pools`, `host`, `agent` and `preconditions`. A row whose `reviews` or
 * `fixes` names a PR is marked `prFollowUp`. Every other key is ignored on purpose.
 */
function candidateFrom(raw: Record<string, unknown>, context: AdoptedRowContext): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    id: raw['name'],
    budget: raw['cost_budget'] ?? 0,
    minutes: raw['budget_minutes'],
    planMinutes: raw['plan_minutes'],
    stateFile: expandHome(raw['state_file'], context.home),
    lock: raw['lock'] ?? null,
    project: raw['project'],
    selfWork: raw['self_work'] ?? raw['selfWork'],
    prFollowUp: [raw['reviews'], raw['fixes']].some((link) => typeof record(link)?.['pr'] === 'string') || undefined,
    brief: raw['brief'],
    cwd: expandHome(raw['cwd'], context.home),
    class: raw['class'],
    workKind: raw['work_kind'],
    authorModel: raw['author_model'],
    largeOutput: raw['large_output'] ?? raw['largeOutput'],
    agent: raw['agent'],
    host: raw['host'],
    pools: raw['pools'],
    fragments: raw['fragments'],
    preconditions: Array.isArray(raw['preconditions'])
      ? raw['preconditions'].flatMap((entry: unknown) => precondition(entry, context.done))
      : raw['preconditions'],
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

/** The row, or why the daemon would refuse it. */
export function mapAdoptedRow(raw: unknown, context: AdoptedRowContext): { readonly row: QueueRow } | { readonly why: string } {
  const row = record(raw)
  if (row === undefined) return { why: 'not an object' }
  const parsed = QueueRowSchema.safeParse(candidateFrom(row, context))
  if (!parsed.success) {
    return { why: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'row'}: ${issue.message}`).join('; ') }
  }
  const why = queueRowLoadWhy(parsed.data, context.folder)
  return why === null ? { row: parsed.data } : { why }
}

export function pendingLane(item: unknown): string | null {
  const lane = record(item)?.['lane']
  return typeof lane === 'string' && lane !== 'pending' ? lane : null
}

/** `positronic queue hold` marks a row this way. It keeps its place and its name, and no run takes it. */
export const isHeldRow = (item: unknown): boolean => record(item)?.['hold'] === true

/** Check files in lane order. A duplicate is a refusal even if the first copy was invalid. */
export function checkDirectoryRow(item: unknown, where: string, context: AdoptedRowContext & {
  readonly seen: Map<string, string>
  readonly known: ReadonlySet<string>
  readonly doneAt: ReadonlyMap<string, string>
}): { row: QueueRow } | { id: string; why: string } | null {
  const name = record(item)?.['name']
  const id = typeof name === 'string' ? name : where
  const first = context.seen.get(id)
  if (first !== undefined) return { id, why: `${where}: ${id} is already queued at ${first}` }
  context.seen.set(id, where)
  if (context.known.has(id) || isHeldRow(item)) return null
  const finished = context.doneAt.get(id)
  if (finished !== undefined) return { id, why: `${where}: ${id} has a done record at ${finished}, so this run does not start it again` }
  const mapped = mapAdoptedRow(item, context)
  return 'why' in mapped ? { id, why: `${where}: ${mapped.why}` } : mapped
}
