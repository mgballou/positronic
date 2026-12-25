import { createHash } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { reviewerAbove } from '../../../packages/deciding/src/index.js'
import type { Event, ReviewTiersConfig, RunState, Task } from '../../../packages/deciding/src/index.js'
import { archiveFile, createFile, readText } from '../../../packages/runtime/src/index.js'

/**
 * **A code sentinel naming a PR files one review, on the
 * model tier above the code's author, before the sentinel is consumed.**
 *
 * The sentinel is the one durable moment that has both halves: the row that
 * says which model wrote the code, and the PR that says what to review. The
 * review goes into the instance's own queue as a file in `queue/<lane>/`, so it
 * outlives the run, and the queue loader adds it on the next tick like any
 * other row. It is a `review` work kind with its `authorModel`, so admission
 * starts it on the next tier in `reviewTiers` and on nothing at or below the
 * author (`reviewerFor` in `packages/deciding/src/decide.ts`).
 *
 * **One review per PR.** The row is filed before `sentinel.seen` is appended,
 * so a daemon that dies between the two leaves the sentinel unread and nothing
 * in the log; its successor files again. That retry, and a second code row
 * pushing to the same PR, both find the first review and file nothing: a row in
 * the lane folder, `queue/pending/` or `queue/archive/` whose `reviews.pr`
 * names the same PR is a review filed, in flight or done. The row's name comes from the PR, and the file is
 * created only when nothing is there, so two filings cannot both write.
 *
 * **One run per review.** The queue loader adds a row once per run, and reads
 * the lane folder afresh in every run. So when a review's done sentinel is
 * seen, its row moves to `queue/archive/`, before `sentinel.seen` is appended:
 * no later run loads it, and the once-per-PR search still finds it there.
 *
 * A review that asks for changes starts the rounds in `review-rounds.ts`, which
 * file each fix and the one review of it, up to a bound.
 */

/** Core's budget for a filed row (`PROPOSAL_MINUTES`, `PROPOSAL_DOLLARS`). */
const REVIEW_MINUTES = 35
export const REVIEW_DOLLARS = 6
export const PENDING = 'pending'
/** Where a finished review's row goes: a folder no lane reads, as in the legacy core. */
export const ARCHIVE = 'archive'
/** A row name, as `QueueRowSchema` and `SentinelSchema` take one. */
const ROW_NAME = /^[a-z][a-z0-9_-]{0,31}$/

export type ReviewRequest = {
  /** The instance folder, which holds `queue/`. */
  readonly folder: string
  /** The run's lane; the row goes into `queue/<lane>/`. */
  readonly lane: string
  /** The code row whose sentinel names the PR. */
  readonly task: Task
  /** The PR the sentinel names. */
  readonly pr: string
  /** The model the code row's last `task.started` recorded; `null` or absent is the CLI's default, which has no rank. */
  readonly authorModel: string | null | undefined
  readonly tiers: ReviewTiersConfig | undefined
  /** Set for the review of a fix: which round it closes, and what the review before it asked for. */
  readonly round?: { readonly number: number; readonly asked: string }
}

export type ReviewFiled =
  /** A new review row, at `path`. */
  | { readonly kind: 'filed'; readonly name: string; readonly path: string }
  /** A review for this PR was already filed or is in flight, at `path`. Nothing was written. */
  | { readonly kind: 'already'; readonly path: string }
  /** No review can be ranked above this author, so none was filed. */
  | { readonly kind: 'refused'; readonly why: string }

/** Whether a finished row is code, whose PR is reviewed. */
export const isCodeRow = (task: Task): boolean => task.class === 'code' || task.workKind === 'code'

/** The model the task's latest start recorded, from the run's log. */
export function authorModelOf(events: readonly Event[], task: Task['id']): string | null | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at]!
    if (event.kind === 'task.started' && event.task === task) return event.model
  }
  return undefined
}

/**
 * The same PR written two ways reads as one: a GitHub pull URL (any trailing
 * path, query or slash) and `owner/repo#n` both become `owner/repo#n`. Anything
 * else is compared as written, trimmed.
 */
export function canonicalPr(pr: string): string {
  const text = pr.trim()
  const url = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(text)
  if (url !== null) return `${url[1]!}/${url[2]!}#${url[3]!}`.toLowerCase()
  const short = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(text)
  if (short !== null) return `${short[1]!}/${short[2]!}#${short[3]!}`.toLowerCase()
  return text
}

/**
 * The names a review of this PR may take, readable first: `review-<repo>-<n>`,
 * the repo cut to fit a row name. The second, from a hash of the PR, is for a
 * readable name another PR already holds (two owners' repos of one name).
 */
export const reviewNamesFor = (pr: string, round?: number): readonly string[] =>
  rowNamesFor('review', pr, round === undefined ? '' : `-r${round}`)

/** `<prefix>-<repo>-<n><suffix>`, then the hashed name, for any row the daemon files about a PR. */
export function rowNamesFor(prefix: string, pr: string, suffix = ''): readonly string[] {
  const canonical = canonicalPr(pr)
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 8)
  const hashed = `${prefix}-${hash}`
  const parsed = /^[^/]+\/([^#]+)#(\d+)$/.exec(canonical)
  if (parsed === null) return [`${hashed}${suffix}`]
  const number = parsed[2]!
  const room = 32 - prefix.length - 2 - number.length - suffix.length
  const repo = parsed[1]!.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, Math.max(room, 0)).replace(/-+$/, '')
  const readable = `${repo === '' ? `${prefix}-${number}` : `${prefix}-${repo}-${number}`}${suffix}`
  return ROW_NAME.test(readable) ? [readable, `${`${hashed}-${number}`.slice(0, 32 - suffix.length)}${suffix}`] : [`${hashed}${suffix}`]
}

/**
 * Before `sentinel.seen` is appended: file the review a finished code row's PR
 * is owed, when the sentinel names a PR and the run has an instance folder and
 * a lane. It returns once a row is filed, was already there, or none could be
 * ranked, and the sentinel may be seen. It throws when the filing failed; `readSentinels` raises that as the sentinel's
 * fault, so the sentinel stays unread and the next tick tries again.
 */
export async function fileReviewBeforeSeen(
  folder: string | undefined,
  state: RunState,
  task: Task,
  pr: string | undefined,
  events: readonly Event[],
): Promise<ReviewFiled | null> {
  if (folder === undefined || state.lane === null || pr === undefined || !isCodeRow(task)) return null
  try {
    return await fileReviewOnce({
      folder, lane: String(state.lane), task, pr, authorModel: authorModelOf(events, task.id), tiers: state.reviewTiers,
    })
  } catch (error) {
    throw new Error(`could not file the review of ${pr}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

/**
 * Before the `sentinel.seen` of a review or a fix is appended: move its own row
 * (`queue/<lane>/<task>.json`, holding that one row) to `queue/archive/`, so
 * no later run loads and runs it again. Any other file is left alone. It
 * throws when the move failed, and the sentinel stays unread.
 */
export async function retireReviewBeforeSeen(folder: string | undefined, state: RunState, task: Task): Promise<void> {
  if (folder === undefined || state.lane === null) return
  const path = join(folder, 'queue', String(state.lane), `${String(task.id)}.json`)
  const rows = rowsIn(await readText(path))
  if (rows.length !== 1 || !isReviewNamed(rows[0], String(task.id))) return
  await archiveFile(join(folder, 'queue'), ARCHIVE, path)
}

/** File one review row for a code sentinel naming `pr`, unless that PR has one. */
export async function fileReviewOnce(request: ReviewRequest): Promise<ReviewFiled> {
  const reviewer = reviewerAbove(request.authorModel ?? undefined, request.tiers)
  if (reviewer.kind === 'refused') return reviewer
  const author = request.authorModel!
  if (reviewer.model === author) return { kind: 'refused', why: "a review cannot run on the code author's model" }

  if (request.round === undefined) {
    const canonical = canonicalPr(request.pr)
    const already = await reviewIn(queueDirs(request.folder, request.lane), canonical)
    if (already !== null) return { kind: 'already', path: already }
  }
  return fileRow({
    folder: request.folder, lane: request.lane, pr: request.pr, names: reviewNamesFor(request.pr, request.round?.number),
    brief: briefFor(request, reviewer.model), row: (name, brief) => rowFor(request, name, brief),
  })
}

/** Where a row about a PR may already sit: the lane, `pending`, or `archive`. */
const queueDirs = (folder: string, lane: string): readonly string[] =>
  [lane, PENDING, ARCHIVE].map((place) => join(folder, 'queue', place))

/** File one row and its brief under the first name no other PR's row holds, or answer with the one already there. */
export async function fileRow(input: {
  readonly folder: string
  readonly lane: string
  readonly pr: string
  readonly names: readonly string[]
  readonly brief: string
  readonly row: (name: string, brief: string) => Record<string, unknown>
}): Promise<ReviewFiled> {
  const canonical = canonicalPr(input.pr)
  const laneDir = join(input.folder, 'queue', input.lane)
  await mkdir(laneDir, { recursive: true })
  for (const name of input.names) {
    const holder = await holderOf(queueDirs(input.folder, input.lane).map((dir) => join(dir, `${name}.json`)))
    if (holder !== null) {
      if (holder.rows.some((row) => prOf(row) === canonical)) return { kind: 'already', path: holder.path }
      continue
    }
    const brief = `queue/briefs/${name}.md`
    await mkdir(join(input.folder, 'queue', 'briefs'), { recursive: true })
    // The brief first: a row on disk must never name a brief that is not.
    await createFile(join(input.folder, brief), input.brief)
    const path = join(laneDir, `${name}.json`)
    if (await createFile(path, `${JSON.stringify([input.row(name, brief)], null, 2)}\n`)) return { kind: 'filed', name, path }
    // Something took the name since. Ours, written by a filing that raced this one, is the row.
    if (rowsIn(await readText(path)).some((row) => prOf(row) === canonical)) return { kind: 'already', path }
  }
  return { kind: 'refused', why: `every row name for ${input.pr} is taken by another PR's row` }
}

async function holderOf(paths: readonly string[]): Promise<{ readonly path: string; readonly rows: readonly unknown[] } | null> {
  for (const path of paths) {
    const text = await readText(path)
    if (text !== null) return { path, rows: rowsIn(text) }
  }
  return null
}

function rowFor(request: ReviewRequest, name: string, brief: string): Record<string, unknown> {
  const cwd = request.task.cwd ?? null
  const project = request.task.project ?? (cwd === null ? undefined : basename(String(cwd)) || undefined)
  return {
    name,
    class: 'review',
    work_kind: 'review',
    author_model: request.authorModel,
    brief,
    ...(cwd === null ? {} : { cwd: String(cwd) }),
    budget_minutes: REVIEW_MINUTES,
    cost_budget: REVIEW_DOLLARS,
    // The author's own lock: the review works in the author's folder, so it keeps the rule the author kept.
    lock: request.task.lock === null ? null : String(request.task.lock),
    ...(project === undefined ? {} : { project }),
    reviews: {
      task: String(request.task.id), pr: request.pr,
      ...(request.round === undefined ? {} : { round: request.round.number }),
    },
  }
}

function briefFor(request: ReviewRequest, reviewerModel: string): string {
  return `${[
    `# Review ${String(request.task.id)}`,
    '',
    `Review unmerged PR ${request.pr} against its stated intent and diff.`,
    'Return exactly one verdict: merge, merge with a note, or do not merge, with a reason.',
    'Change no code and comment on nothing.',
    'In your sentinel, set the top-level field `verdict` to `merge` (with or without a note) or to `changes` (do not merge).',
    'With `changes`, `outcome` must list every change you ask for: a fix row is sent that text, and the rounds are few.',
    ...(request.round === undefined ? [] : [
      '', `This is the review of fix ${request.round.number}. The review before it asked for:`, '', request.round.asked,
    ]),
    '',
    `- Code model: ${request.authorModel ?? 'unknown'}`,
    `- Reviewer model: ${reviewerModel}`,
  ].join('\n')}\n`
}

/**
 * The file holding a review row for this PR, searching each queue folder (or a
 * single file) in name order; `null` when none does. An unreadable file holds
 * no review: the queue loader reports it, and it reviews nothing.
 */
async function reviewIn(places: readonly string[], canonical: string): Promise<string | null> {
  for (const place of places) {
    const files = place.endsWith('.json')
      ? [place]
      : (await readdir(place).catch(() => [] as string[])).filter((name) => name.endsWith('.json')).sort().map((name) => join(place, name))
    for (const file of files) {
      if (rowsIn(await readText(file).catch(() => null)).some((row) => reviewsPr(row, canonical))) return file
    }
  }
  return null
}

export function rowsIn(text: string | null): readonly unknown[] {
  if (text === null) return []
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    return []
  }
  if (Array.isArray(value)) return value
  if (typeof value !== 'object' || value === null) return []
  const tasks: unknown = Reflect.get(value, 'tasks')
  return Array.isArray(tasks) ? tasks : [value]
}

/** The canonical PR a row reviews (`reviews`) or fixes (`fixes`); `null` for any other row. */
function prOf(row: unknown): string | null {
  const pr = linkOf(row, 'reviews')?.pr ?? linkOf(row, 'fixes')?.pr
  return pr === undefined ? null : canonicalPr(pr)
}

/** A row's `reviews` or `fixes` field, when it names a PR. */
export function linkOf(row: unknown, field: 'reviews' | 'fixes'): { readonly pr: string; readonly task?: string; readonly round?: number } | null {
  if (typeof row !== 'object' || row === null) return null
  const link: unknown = Reflect.get(row, field)
  if (typeof link !== 'object' || link === null) return null
  const [pr, task, round]: unknown[] = [Reflect.get(link, 'pr'), Reflect.get(link, 'task'), Reflect.get(link, 'round')]
  if (typeof pr !== 'string') return null
  return { pr, ...(typeof task === 'string' ? { task } : {}), ...(typeof round === 'number' ? { round } : {}) }
}

const isReviewNamed = (row: unknown, name: string): boolean =>
  typeof row === 'object' && row !== null && Reflect.get(row, 'name') === name && (linkOf(row, 'reviews') ?? linkOf(row, 'fixes')) !== null

const reviewsPr = (row: unknown, canonical: string): boolean => {
  const link = linkOf(row, 'reviews')
  return link !== null && canonicalPr(link.pr) === canonical
}
