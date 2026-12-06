import { execFile } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'

import type { EventDraft, Instant, RunState, Task } from '../../../packages/deciding/src/index.js'
import { PATHS_NEWLINE, PATHS_NO_DIRECTORY, PATHS_UNSUPPORTED_GLOB, queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { normalizeSubPath, pathsOverlap, repoIdentity } from '../../../packages/locks/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

const FROM_PATH_GATE = { kind: 'source', source: sourceId('daemon-path-gate') } as const

/** Every hold this gate places starts with this, so the other gates leave it alone. */
export const PATH_HOLD_PREFIX = 'paths-'

export type OpenPullRequest = {
  readonly number: number
  readonly branch: string
  /** Repo-relative files the pull request changes. */
  readonly files: readonly string[]
}

/**
 * The open pull requests of the repository at `cwd`. It throws when it cannot
 * tell: the gate then holds, because a failed read is not a clear road.
 */
export type PullRequestLister = (cwd: string, options?: { readonly fresh?: boolean }) => Promise<readonly OpenPullRequest[]>

/** Run `gh` with these arguments in `cwd` and return its stdout. */
export type GhRunner = (args: readonly string[], cwd: string) => Promise<string>

/** The most open pull requests one read returns. A list that fills it is treated as unreadable. */
export const PULL_REQUEST_LIMIT = 200
/** `gh pr list --json files` returns this many files at most for one pull request. */
export const PULL_REQUEST_FILE_LIMIT = 100

export const runGh: GhRunner = (args, cwd) => new Promise((resolve, reject) => {
  execFile('gh', [...args], { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 20_000 }, (error, stdout) => {
    if (error === null) resolve(stdout)
    else reject(error)
  })
})

/**
 * What `gh` says when the directory has no remote or no repository at all, so nothing can be open.
 * Its "none of the git remotes ... point to a known GitHub host" is not here: a GitHub Enterprise host gh is
 * not logged in to says the same, and an empty list would then let rows start beside open pull requests.
 */
const NO_GITHUB = /no git remotes found|not a git repository/i
const failureText = (error: unknown): string =>
  [error instanceof Error ? error.message : String(error), typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''].join('\n')

/**
 * Sort a `gh` failure into a small fixed set, so the hold reason says what went wrong and stays the same
 * across request IDs and timestamps. Order matters: the first match wins. Rate limit goes before auth because
 * GitHub sends most REST rate limits, and all secondary ones, as HTTP 403: the operator must wait, not log in again.
 */
export function ghFailureClass(text: string): string {
  if (/rate limit|\bHTTP 429\b|abuse detection/i.test(text)) return 'rate-limit'
  if (/not logged in|authentication|bad credentials|\bHTTP 40[13]\b|\b40[13]\b.*(unauthorized|forbidden)/i.test(text)) return 'auth'
  if (/could not resolve host|no such host|unknown host|none of the git remotes/i.test(text)) return 'unknown-host'
  const status = /\bHTTP (\d{3})\b/i.exec(text)
  if (status !== null) return `http-${status[1]}`
  return 'other'
}

/**
 * List open pull requests through `gh pr list`. GitHub reports an open pull
 * request until it merges or closes, whatever its checks say and however far
 * its base has moved, so only a merge or a close takes it off this list. `gh`
 * returns the first 100 changed files of each pull request, and the list stops at
 * `PULL_REQUEST_LIMIT`.
 */
export function ghPullRequests(run: GhRunner = runGh): PullRequestLister {
  return async (cwd) => {
    let out: string
    try {
      out = await run(['pr', 'list', '--state', 'open', '--limit', String(PULL_REQUEST_LIMIT), '--json', 'number,headRefName,files'], cwd)
    } catch (error) {
      // A directory with no remote or no repository has no pull requests to wait for; any other failure (network, token, quota, an unknown host) holds.
      const text = failureText(error)
      if (NO_GITHUB.test(text)) return []
      // Keep request IDs, timestamps and other changing diagnostics out of the hold identity: name a fixed class only.
      throw new Error(`gh pr list failed (${ghFailureClass(text)})`)
    }
    const parsed: unknown = JSON.parse(out)
    if (!Array.isArray(parsed)) throw new Error('gh pr list did not return a list')
    // A full page may have left one out, and a missing rival would release a row early: hold instead.
    if (parsed.length >= PULL_REQUEST_LIMIT) throw new Error(`${parsed.length} open pull requests fill the list limit`)
    return parsed.map((entry: unknown): OpenPullRequest => {
      const row = entry as { number?: unknown; headRefName?: unknown; files?: unknown }
      if (typeof row.number !== 'number' || typeof row.headRefName !== 'string' || !Array.isArray(row.files)) {
        throw new Error('gh pr list returned an entry without number, branch and files')
      }
      const files = row.files.flatMap((file: unknown) =>
        typeof file === 'object' && file !== null && 'path' in file && typeof file.path === 'string' ? [file.path] : [])
      // GitHub returns the first 100 files: a full page may hide the one that overlaps, so it stands for the whole repo.
      return { number: row.number, branch: row.headRefName, files: files.length >= PULL_REQUEST_FILE_LIMIT ? ['.'] : files }
    })
  }
}

/** Ask GitHub at most once per `ttlMs` per directory: the daemon ticks once a second. */
export function cachedPullRequests(list: PullRequestLister, ttlMs: number, clock: () => number): PullRequestLister {
  const seen = new Map<string, { readonly at: number; readonly result: { readonly pulls: readonly OpenPullRequest[] } | { readonly error: unknown } }>()
  return async (cwd, options) => {
    const held = seen.get(cwd)
    // `fresh` skips the window: a row about to start must not rest on a list read before the last pull request opened.
    if (options?.fresh !== true && held !== undefined && clock() - held.at < ttlMs) {
      if ('error' in held.result) throw held.result.error
      return held.result.pulls
    }
    try {
      const pulls = await list(cwd)
      seen.set(cwd, { at: clock(), result: { pulls } })
      return pulls
    } catch (error) {
      seen.set(cwd, { at: clock(), result: { error } })
      throw error
    }
  }
}

/** One spelling per path; a path that cannot be normalized stands for the whole repo, the widest hold. */
function spelled(paths: readonly string[]): string[] {
  return paths.map((path) => {
    try { return normalizeSubPath(path) } catch { return '.' }
  })
}

/** Names the repository a directory belongs to. */
export type RepoResolver = (cwd: string) => Promise<string>

const commonDirs = new Map<string, string>()
const failedLookups = new Map<string, number>()
/** A directory git cannot place is asked about again after this long, not on every tick. */
const LOOKUP_RETRY_MS = 30_000

/**
 * The repository a directory belongs to, by `git rev-parse --git-common-dir`,
 * so a checkout, a linked worktree and a subfolder are one repo. A directory
 * git cannot place stands for itself. A repo's location does not change, so
 * a found answer is kept.
 */
export const gitRepoOf: RepoResolver = async (cwd) => {
  const held = commonDirs.get(cwd)
  if (held !== undefined) return held
  if (Date.now() - (failedLookups.get(cwd) ?? -Infinity) < LOOKUP_RETRY_MS) return repoIdentity(cwd)
  const found = await new Promise<string | null>((done) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { timeout: 10_000 }, (error, stdout) => {
      const line = stdout.trim()
      done(error !== null || line === '' ? null : repoIdentity(isAbsolute(line) ? line : resolve(cwd, line)))
    })
  })
  // A failed lookup (a worktree not made yet, a slow git) is retried after a short wait, not kept for good.
  if (found === null) { failedLookups.set(cwd, Date.now()); return repoIdentity(cwd) }
  commonDirs.set(cwd, found)
  return found
}

type Blocker = { readonly why: string; readonly by: string }

/**
 * What stops each waiting row that declares `paths`, in queue order.
 *
 * 1. A row of the same repo that still has work to do and writes an overlapping
 *    path goes first: any earlier row, and any running row whatever its place,
 *    since an earlier row can be amended onto a running row's path. A waiting row that has a
 *    precondition other than `always` is not counted: it may be waiting on this
 *    very row (`after`, a file or signal this row makes), and holding this row
 *    behind it would stop both. Once it is ready and this row is running, the
 *    running-row rule holds it instead.
 * 2. An open pull request that changes an overlapping path holds the row. Only
 *    its merge (or close) takes it off GitHub's open list; failed checks and a
 *    base that has moved leave it open, so neither lifts the hold. A list read
 *    inside the cache window never lifts a hold: before a held row is let go the
 *    list is read again fresh, since the pull request that matters may have
 *    opened in that window.
 * 3. A pull-request read that failed holds the row too.
 *
 * Rows without `paths` are never held here.
 */
export async function pathBlockers(input: {
  readonly state: RunState
  readonly list: PullRequestLister
  readonly folder: string
  readonly repoOf?: RepoResolver
  /** Rows held for any reason when the tick began, before another gate lifted its hold. */
  readonly heldBefore?: ReadonlySet<string>
}): Promise<ReadonlyMap<string, Blocker>> {
  const { state, list, folder } = input
  const repoOf = input.repoOf ?? gitRepoOf
  /** Rows this gate already holds: the ones a release is decided for. */
  // A row held for any reason (disk, trust, paths) is released only on a fresh read of the list.
  // A row another gate still holds gets no fresh read: its release is not this gate's to decide, so the read would be thrown away.
  const otherHold = new Set((state.heldRows ?? []).filter((row) => !row.why.startsWith(PATH_HOLD_PREFIX)).map((row) => String(row.task)))
  const wasHeld = new Set([...(state.heldRows ?? []).map((row) => String(row.task)), ...(input.heldBefore ?? [])].filter((id) => !otherHold.has(id)))
  const blockers = new Map<string, Blocker>()
  const earlier: { readonly task: Task; readonly paths: readonly string[] }[] = []
  const reads = new Map<string, Promise<{ readonly pulls: readonly OpenPullRequest[] } | { readonly failed: string }>>()
  const read = (cwd: string, fresh: boolean) => {
    const key = `${fresh ? 'fresh' : 'any'}:${cwd}`
    let pending = reads.get(key)
    if (pending === undefined) {
      pending = list(cwd, { fresh }).then((pulls) => ({ pulls }), (error: unknown) => ({ failed: error instanceof Error ? error.message : String(error) }))
      reads.set(key, pending)
      // A fresh read also answers later plain reads this pass.
      if (fresh) reads.set(`any:${cwd}`, pending)
    }
    return pending
  }
  /** A waiting row with a precondition may not be able to start before a later row does. */
  const unready = (task: Task): boolean => (task.preconditions ?? []).some((p) => p.kind !== 'always')
  /** Rows that have not started, with their repository: a pull request on one of their branches in that repo is an earlier attempt, ordered by the queue and not a rival. */
  const waitingRepo = new Map<string, string>()
  for (const q of queueView(state)) {
    if (q.kind === 'pending' && !state.started.includes(q.task.id)) waitingRepo.set(String(q.task.id), await repoOf(String(q.task.cwd ?? folder)))
  }
  const running = queueView(state).flatMap((queued) =>
    queued.kind === 'running' || (queued.kind === 'pending' && state.started.includes(queued.task.id))
      ? [{ task: queued.task, paths: queued.task.paths === undefined ? [] : spelled(queued.task.paths) }]
      : [])

  for (const queued of queueView(state)) {
    if (queued.kind === 'resolved') continue
    const task = queued.task
    const paths = task.paths === undefined ? [] : spelled(task.paths)
    const waiting = queued.kind === 'pending' && !state.started.includes(task.id)
    const hasNewline = task.paths?.some((path) => /[\r\n]/.test(path)) === true
    const hasBraceGlob = task.paths?.some((path) => /[{}]/.test(path)) === true
    if (waiting && hasNewline) {
      blockers.set(String(task.id), { why: `${PATHS_NEWLINE}: paths must be single-line repo-relative paths`, by: 'row path' })
    } else if (waiting && hasBraceGlob) {
      blockers.set(String(task.id), { why: `${PATHS_UNSUPPORTED_GLOB}: brace globs are unsupported; use literal repo-relative paths`, by: 'row path' })
    } else if (waiting && paths.length > 0 && (task.cwd === undefined || task.cwd === null)) {
      // Without a directory the row cannot say which repository its paths are in, and the instance folder is no repository.
      blockers.set(String(task.id), { why: `${PATHS_NO_DIRECTORY}: the row lists paths but names no cwd`, by: 'row without cwd' })
    } else if (waiting && paths.length > 0) {
      const mine = await repoOf(String(task.cwd ?? folder))
      let ahead: (typeof earlier)[number] | undefined
      for (const row of [...earlier, ...running.filter((other) => !earlier.some((entry) => entry.task.id === other.task.id))]) {
        if (row.task.id !== task.id && !(unready(row.task) && !running.some((other) => other.task.id === row.task.id)) && pathsOverlap(row.paths, paths) && await repoOf(String(row.task.cwd ?? folder)) === mine) { ahead = row; break }
      }
      if (ahead !== undefined) {
        blockers.set(String(task.id), { why: `${PATH_HOLD_PREFIX}overlap: row ${String(ahead.task.id)} writes the same path`, by: `row ${String(ahead.task.id)}` })
      } else {
        const cwd = String(task.cwd ?? folder)
        // An earlier attempt of this row, or of another waiting row, is not a rival: the queue order already places those rows.
        const rivalIn = (pulls: readonly OpenPullRequest[]) =>
          pulls.find((pull) => waitingRepo.get(pull.branch) !== mine && pathsOverlap(spelled(pull.files), paths))
        let result = await read(cwd, false)
        // A hold ends only on a fresh read: the PR that matters may have opened inside the cache window.
        // A row never held reads the cached list, so a row that waits for a seat costs one read a window.
        if (wasHeld.has(String(task.id)) && !('failed' in result) && rivalIn(result.pulls) === undefined) result = await read(cwd, true)
        if ('failed' in result) {
          blockers.set(String(task.id), { why: `${PATH_HOLD_PREFIX}unreadable: could not list open pull requests (${result.failed})`, by: 'pull request list' })
        } else {
          const rival = rivalIn(result.pulls)
          if (rival !== undefined) {
            blockers.set(String(task.id), { why: `${PATH_HOLD_PREFIX}overlap: pull request #${rival.number} is open on the same path`, by: `pull request #${rival.number}` })
          }
        }
      }
    }
    if (paths.length > 0) earlier.push({ task, paths })
  }
  return blockers
}

/**
 * Whether a start the daemon is about to admit must wait: the path gate holds
 * it, or it overlaps a same-repo start already admitted in this same decision
 * (the first in queue order goes; the other is held by the running-row rule on
 * the next tick). Two rows whose preconditions clear together reach `decide`
 * in one batch, and only this check sees both.
 */
export async function pathsBlockStart(
  state: RunState,
  task: Task,
  admitted: readonly { readonly kind: string; readonly task?: Task['id'] }[],
  folder: string,
  repoOf: RepoResolver = gitRepoOf,
): Promise<boolean> {
  if ((state.heldRows ?? []).some((held) => held.task === task.id && held.why.startsWith(PATH_HOLD_PREFIX))) return true
  if (task.paths === undefined || task.cwd === undefined || task.cwd === null) return false
  const mine = spelled(task.paths)
  const repo = await repoOf(String(task.cwd))
  for (const command of admitted) {
    const other = command.kind === 'start-task' ? state.queue.find((candidate) => candidate.id === command.task) : undefined
    if (other?.paths === undefined || other.cwd === undefined || other.cwd === null || !pathsOverlap(spelled(other.paths), mine)) continue
    if (await repoOf(String(other.cwd)) === repo) return true
  }
  return false
}

/**
 * Hold a waiting row whose `paths` overlap earlier work, and release it once
 * nothing overlaps. The reasons mirror the disk gate's: a held row is not
 * startable, so it takes no seat from rows behind it, and a changed reason
 * replaces the old hold. Returns whether the log changed, so the caller
 * replays before it decides.
 */
export async function gatePathConflicts(input: {
  readonly state: RunState
  readonly log: EventLog
  readonly list: PullRequestLister
  readonly folder: string
  readonly repoOf?: RepoResolver
  readonly heldBefore?: ReadonlySet<string>
  readonly now: Instant
}): Promise<boolean> {
  const { state, log, list, folder, now } = input
  const base = { at: now, origin: FROM_PATH_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  const standing = new Map((state.heldRows ?? []).filter((row) => row.why.startsWith(PATH_HOLD_PREFIX)).map((row) => [String(row.task), row]))
  const waiting = new Map(queueView(state)
    .filter((queued) => queued.kind === 'pending' && !state.started.includes(queued.task.id))
    .map((queued) => [String(queued.task.id), queued.task]))
  const declares = [...waiting.values()].some((task) => task.paths !== undefined && task.paths.length > 0)
  const blockers = declares ? await pathBlockers({ state, list, folder, ...(input.repoOf === undefined ? {} : { repoOf: input.repoOf }), ...(input.heldBefore === undefined ? {} : { heldBefore: input.heldBefore }) }) : new Map<string, Blocker>()

  let changed = false
  for (const [id, hold] of standing) {
    const blocker = blockers.get(id)
    if (blocker?.why === hold.why) continue
    await log.append({ ...base, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    changed = true
  }
  for (const [id, blocker] of blockers) {
    const task = waiting.get(id)
    if (task === undefined || standing.get(id)?.why === blocker.why) continue
    // A row held at claim for another reason keeps that hold; this gate adds its own on top once that lifts.
    if ((state.heldRows ?? []).some((row) => String(row.task) === id && !row.why.startsWith(PATH_HOLD_PREFIX))) continue
    await log.append({ ...base, kind: 'task.held', task: task.id, cwd: String(task.cwd ?? folder), file: blocker.by, why: blocker.why } satisfies EventDraft)
    changed = true
  }
  return changed
}
