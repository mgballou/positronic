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
 */

/** Core's budget for a filed row (`PROPOSAL_MINUTES`, `PROPOSAL_DOLLARS`). */
const REVIEW_MINUTES = 35
const REVIEW_DOLLARS = 6
const PENDING = 'pending'
/** Where a finished review's row goes: a folder no lane reads, as in the legacy core. */
const ARCHIVE = 'archive'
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
export function reviewNamesFor(pr: string): readonly string[] {
  const canonical = canonicalPr(pr)
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 8)
  const hashed = `review-${hash}`
  const parsed = /^[^/]+\/([^#]+)#(\d+)$/.exec(canonical)
  if (parsed === null) return [hashed]
  const number = parsed[2]!
  const room = 32 - 'review-'.length - 1 - number.length
  const repo = parsed[1]!.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, Math.max(room, 0)).replace(/-+$/, '')
  const readable = repo === '' ? `review-${number}` : `review-${repo}-${number}`
  return ROW_NAME.test(readable) ? [readable, `${hashed}-${number}`.slice(0, 32)] : [hashed]
}

/**
 * What `readSentinels` does about reviews before it appends a done sentinel's
 * `sentinel.seen`: file the review a code row's PR is owed, and retire a
 * finished review's row. It throws when either failed, and the sentinel stays
 * unread for the next tick.
 */
export async function reviewsBeforeSeen(
  folder: string | undefined,
  state: RunState,
  task: Task,
  pr: string | undefined,
  events: readonly Event[],
): Promise<void> {
  await fileReviewBeforeSeen(folder, state, task, pr, events)
  await retireReviewBeforeSeen(folder, state, task)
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
): Promise<void> {
  if (folder === undefined || state.lane === null || pr === undefined || !isCodeRow(task)) return
  try {
    await fileReviewOnce({
      folder, lane: String(state.lane), task, pr, authorModel: authorModelOf(events, task.id), tiers: state.reviewTiers,
    })
  } catch (error) {
    throw new Error(`could not file the review of ${pr}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

/**
 * Before a review's `sentinel.seen` is appended: move the review's own row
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

  const canonical = canonicalPr(request.pr)
  const laneDir = join(request.folder, 'queue', request.lane)
  const already = await reviewIn([laneDir, join(request.folder, 'queue', PENDING), join(request.folder, 'queue', ARCHIVE)], canonical)
  if (already !== null) return { kind: 'already', path: already }

  await mkdir(laneDir, { recursive: true })
  for (const name of reviewNamesFor(request.pr)) {
    const brief = `queue/briefs/${name}.md`
    await mkdir(join(request.folder, 'queue', 'briefs'), { recursive: true })
    // The brief first: a row on disk must never name a brief that is not.
    await createFile(join(request.folder, brief), briefFor(request, reviewer.model))
    const path = join(laneDir, `${name}.json`)
    const row = rowFor(request, name, brief)
    if (await createFile(path, `${JSON.stringify([row], null, 2)}\n`)) return { kind: 'filed', name, path }
    // Something holds the name. Ours, written by a filing that raced this one, is the review.
    if (await reviewIn([path], canonical) !== null) return { kind: 'already', path }
  }
  return { kind: 'refused', why: `every review name for ${request.pr} is taken by another PR's row` }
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
    reviews: { task: String(request.task.id), pr: request.pr },
  }
}

function briefFor(request: ReviewRequest, reviewerModel: string): string {
  return `${[
    `# Review ${String(request.task.id)}`,
    '',
    `Review unmerged PR ${request.pr} against its stated intent and diff.`,
    'Return exactly one verdict: merge, merge with a note, or do not merge, with a reason.',
    'Set the top-level sentinel field "verdict" to "PASS" for either merge recommendation or "FAIL" for do not merge.',
    'Change no code and comment on nothing.',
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

function rowsIn(text: string | null): readonly unknown[] {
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

function isReviewNamed(row: unknown, name: string): boolean {
  if (typeof row !== 'object' || row === null || Reflect.get(row, 'name') !== name) return false
  const reviews: unknown = Reflect.get(row, 'reviews')
  return typeof reviews === 'object' && reviews !== null && typeof Reflect.get(reviews, 'pr') === 'string'
}

function reviewsPr(row: unknown, canonical: string): boolean {
  if (typeof row !== 'object' || row === null) return false
  const reviews: unknown = Reflect.get(row, 'reviews')
  if (typeof reviews !== 'object' || reviews === null) return false
  const pr: unknown = Reflect.get(reviews, 'pr')
  return typeof pr === 'string' && canonicalPr(pr) === canonical
}
