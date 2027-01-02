import { mkdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { absPath, instant, openDecisionsIn, recapDataFor, ruleId } from '../../../packages/deciding/src/index.js'
import type { Event, PushReport, RecapData, RecapExtras, RunId, RunState } from '../../../packages/deciding/src/index.js'
import { cleanGitDiagnostic, pushWorkspace, readText, replaceFile } from '../../../packages/runtime/src/index.js'
import type { GitCommandRunner } from '../../../packages/runtime/src/index.js'
import { listQuestions } from '../../../packages/runtime/src/questions.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { renderRecap } from '../../../renderers/recap/index.js'
import { fileMergeCycleStore } from './merge-cycle.js'
import { stoppedRoundLines } from './review-rounds.js'
import { foldStartFailures } from './start-failures.js'

type ObserveFault = (log: EventLog, clock: () => number, operation: string, error: unknown) => Promise<void>

/**
 * `work`, or `false` once the deadline passes. A stalled filesystem operation can settle later: `work` must
 * never write to the event log, because publication has timed out by then.
 */
async function beforeDeadline<T>(work: Promise<T>, clock: () => number, deadline: number): Promise<T | false> {
  const expired = () => clock() >= deadline
  let timer: ReturnType<typeof setInterval> | undefined
  try {
    const timeout = new Promise<false>(resolve => {
      timer = setInterval(() => {
        if (expired()) resolve(false)
      }, Math.min(1_000, Math.max(1, deadline - clock())))
    })
    const result = await Promise.race([work, timeout])
    return expired() ? false : result
  } finally {
    clearInterval(timer)
  }
}

// The JSON receipt preserves the declarations. Pages live outside the task directories.
async function writePages(
  base: string, data: RecapData, state: RunState, clock: () => number, deadline: number,
  observe: (operation: string, error: unknown) => Promise<void>,
): Promise<boolean> {
  let pages: ReturnType<typeof renderRecap>
  try {
    const artifactLinks = (data.artifactLinks ?? []).map(link => {
      const cwd = state.queue.find(task => task.id === link.task)?.cwd
      if (!cwd || link.href !== link.path) return link
      return { ...link, href: pathToFileURL(resolve(cwd, link.path)).href }
    })
    pages = renderRecap({ ...data, artifactLinks })
  } catch (error) {
    await observe('recap rendering', error)
    return clock() < deadline
  }

  if (clock() >= deadline) return false
  const results = await beforeDeadline(Promise.allSettled([
    replaceFile(base + '.md', pages.markdown),
    replaceFile(base + '.html', pages.html),
  ]), clock, deadline)
  if (results === false) return false
  const [markdown, html] = results
  if (markdown.status === 'rejected') await observe('recap markdown', markdown.reason)
  if (html.status === 'rejected') await observe('recap html', html.reason)
  return clock() < deadline
}

const RECAP_RETRY_INTERVAL_MS = 5_000
const RECAP_RETRY_MAX_INTERVAL_MS = 60_000

function recapRetryIsDue(events: readonly Event[], recap: string, now: number): boolean {
  const failures = foldStartFailures(events)
  const count = failures.recapFailures[recap] ?? 0
  if (count === 0) return true
  const interval = recapRetryIntervalMs(count)
  return now - (failures.recapLastFailureAt[recap] ?? Number.NEGATIVE_INFINITY) >= interval
}

function recapRetryIntervalMs(failures: number): number {
  return Math.min(RECAP_RETRY_INTERVAL_MS * 2 ** failures, RECAP_RETRY_MAX_INTERVAL_MS)
}

/** Push a git-backed workspace once at run end, using the result confirmed by the remote. */
export async function settleWorkspaceAtRunEnd(
  log: EventLog,
  seed: RunState,
  folder: string,
  clock: () => number,
  runner: GitCommandRunner,
): Promise<RunState> {
  const state = await log.replay(seed)
  if (state.settled !== null) return state
  const isGit = await stat(join(folder, '.git')).then(() => true, () => false)
  if (!isGit) return state
  const head = await runner('git', ['rev-parse', '--abbrev-ref', 'HEAD'], folder)
  const status = await runner('git', ['status', '--porcelain'], folder)
  const dirty = status.code === 0 ? status.stdout.split('\n').map((line) => cleanGitDiagnostic(line.trim())).filter(Boolean) : []
  const branch = head.code === 0 ? head.stdout.trim() : ''
  const push: PushReport = branch === ''
    ? { kind: 'not-attempted', why: 'could not determine workspace branch' }
    : branch === 'HEAD'
      ? { kind: 'not-attempted', why: 'detached HEAD' }
      : await pushWorkspace(runner, folder, branch)
  await log.append({ kind: 'workspace.settled', at: instant(clock()), dirty, push })
  return log.replay(seed)
}

/**
 * The open decisions page in the instance's configured vault (`scope.vault`) counts toward
 * needsHim; a missing or unreadable page is none. Each PR whose review rounds this run stopped is carried.
 */
async function recapExtras(vault: string, state: string, folder: string, run: string): Promise<RecapExtras> {
  const text = await readText(join(vault, 'Decisions.md')).catch(() => null)
  // A question that cannot be read still needs him, so it counts by its number alone.
  const open = (await listQuestions(state)).map((question) => 'unreadable' in question ? { id: question.id }
    : { id: question.id, text: question.text, recommendation: question.recommendation, row: question.row })
  return { seeds: [], carried: await stoppedRoundLines(folder, run), decisions: [...open, ...openDecisionsIn(text ?? '')] }
}

export async function publishRecap(
  log: EventLog,
  seed: RunState,
  stateRootPath: string,
  name: string,
  run: RunId,
  clock: () => number,
  recap: string,
  folder: string,
  gitRunner: GitCommandRunner,
  vault: string,
  recordDeferredFault: ObserveFault,
): Promise<RunState> {
  const state = await log.replay(seed)
  if (state.recap !== null) return state
  const history = await log.events()
  const failureIndex = history.findLastIndex((event) => event.kind === 'recap.failed' && event.recap === recap)
  const trigger = (failureIndex > history.findLastIndex((event) =>
    event.kind === 'recap.publishing' && event.recap === recap)
    ? history[failureIndex]!.id
    : foldStartFailures(history).recapTriggers[recap] ?? state.recent.at(-1)?.id)
  if (trigger === undefined || trigger === null) return state
  const lastAttempt = history.findLast((event) => event.kind === 'recap.publishing' && event.recap === recap &&
    String(event.causedBy) === String(trigger))
  const attempts = foldStartFailures(history).recapAttempts[String(trigger)] ?? 0
  if (lastAttempt !== undefined && clock() - Number(lastAttempt.at) < 2_000) return state
  if (!recapRetryIsDue(history, recap, clock())) return state
  if (attempts >= 3) {
    const failures = history.filter((event) => event.kind === 'daemon.fault_observed' && event.operation === 'recap publication')
    const lastFailure = failures.at(-1)
    await log.append({
      at: instant(clock()), kind: 'recap.failed', recap, attempts,
      message: lastFailure?.kind === 'daemon.fault_observed' ? lastFailure.message : 'local recap could not be written',
      ...(lastFailure?.kind === 'daemon.fault_observed' && lastFailure.code !== undefined ? { code: lastFailure.code } : {}),
    })
    return log.replay(seed)
  }
  const at = instant(clock())
  const cause = trigger
  await log.append({
    kind: 'recap.publishing', recap, at,
    origin: { kind: 'core', rule: ruleId('daemon-finish-work') },
    causedBy: cause,
  })
  try {
    const current = await settleWorkspaceAtRunEnd(log, seed, folder, clock, gitRunner)
    const reportDir = resolve(stateRootPath, name, 'recaps')
    const localPath = resolve(reportDir, `${String(run)}.json`)
    const startedAt = current.publishing?.at ?? state.publishing?.at ?? at
    const deadline = Number(startedAt) + current.recapWait
    const writeData = async (): Promise<RecapData> => {
      await mkdir(reportDir, { recursive: true })
      const data = recapDataFor(current, await recapExtras(vault, join(stateRootPath, name), folder, String(run)))
      const repairs = await fileMergeCycleStore(stateRootPath, name, String(run)).repairs!()
      await replaceFile(localPath, `${JSON.stringify(repairs.length === 0 ? data : { ...data, repairs }, null, 2)}\n`)
      return data
    }
    const data = await beforeDeadline(writeData(), clock, deadline)
    const pagesFinished = data !== false && await writePages(resolve(reportDir, run), data, current, clock, deadline,
      (operation, error) => recordDeferredFault(log, clock, operation, error))
    // Leave the open publication for the next decision to end as undelivered.
    const publishedAt = instant(clock())
    if (!pagesFinished || publishedAt >= deadline) return log.replay(seed)
    await log.append({
      kind: 'recap.published', recap,
      receipt: { kind: 'local-only', localPath: absPath(localPath), why: 'The daemon keeps recaps local.' },
      at: publishedAt,
      origin: { kind: 'core', rule: ruleId('daemon-finish-work') },
      causedBy: cause,
    })
  } catch (error) {
    // A failed write is observed, not raised as a standing run fault; retry is self-clearing.
    await recordDeferredFault(log, clock, 'recap publication', error)
    return log.replay(seed)
  }
  return log.replay(seed)
}
