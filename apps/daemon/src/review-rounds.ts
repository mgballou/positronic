import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { paneId } from '../../../packages/deciding/src/index.js'
import type { Event, EventDraft, Instant, PaneId, RunState, Task } from '../../../packages/deciding/src/index.js'
import type { ReviewRounds, Sentinel } from '../../../packages/records/src/index.js'
import { archiveFile, cleanGitDiagnostic, gitCommandDetail, readText, repository } from '../../../packages/runtime/src/index.js'
import type { GitCommandRunner } from '../../../packages/runtime/src/index.js'
import { HerdrClosePending, UnconfirmedHerdrPane } from './herdr-task.js'
import {
  ARCHIVE, PENDING, REVIEW_DOLLARS, authorModelOf, canonicalPr, fileReviewBeforeSeen, fileReviewOnce,
  fileRow, linkOf, retireReviewBeforeSeen, rowNamesFor, rowsIn,
} from './review-once.js'
import { abandonTask } from './supervise.js'

/**
 * **A review that asks for changes files one fix row, and the fix files one
 * review of it, at most `MAX_ROUNDS` times per PR.**
 *
 * The count lives in `var/review-rounds/<hash>.json` in the instance folder, one
 * file per PR, so a new row, run or daemon goes on from the same number. All the
 * rows of a PR share the minutes of the row that opened it. Each row ends before
 * the next is filed, so the repo lock is free between them.
 *
 * The rounds stop when a review asks for changes after the last round, or once
 * that time is spent, or when no model ranks above the one that wrote a fix. A
 * fix, or the review of one, that runs past its own minutes is stopped where it
 * stands. A stop may push the PR's branch and leave one row for a later run
 * (`filed_by_run` keeps it out of this one). That row's own review is the last:
 * if it asks for changes too, the recap says so and nothing more is filed.
 *
 * Files are written before the record, and the record before `sentinel.seen`, so a
 * daemon that dies in between does the same step again and files nothing twice.
 */
export const MAX_ROUNDS = 3

const FIX_PLAN_MINUTES = 35
const MINUTE = 60_000
/** A push that hangs must not hold the daemon's tick, or the lock it is about to free. */
const GIT_TIMEOUT_MS = 120_000

const records = repository('reviewRounds')
const recordsDir = (folder: string): string => join(folder, 'var', 'review-rounds')

/** Where a PR's round record is. */
export const roundsPath = (folder: string, pr: string): string =>
  join(recordsDir(folder), `${createHash('sha256').update(canonicalPr(pr)).digest('hex').slice(0, 16)}.json`)

type RoundRow = ReviewRounds['rows'][number]
type Stop = ReviewRounds['stops'][number]

/** What one step works with: the run, the row that ended, and the PR's record. */
type Step = {
  readonly folder: string
  readonly lane: string
  readonly state: RunState
  readonly task: Task
  readonly now: Instant
  readonly runGit: GitCommandRunner
}

const minutesOf = (task: Task): number => Number(task.minutes) / MINUTE
const fixesIn = (record: ReviewRounds): number => record.rows.filter((row) => row.kind === 'fix').length
const rowOf = (record: ReviewRounds, task: Task): RoundRow | undefined => record.rows.find((row) => row.task === String(task.id))

/** The minutes the PR's rows may still run, or null when the row that opened it is not on record. */
const minutesLeft = (record: ReviewRounds): number | null =>
  record.author.minutes === null ? null : record.author.minutes - record.rows.reduce((sum, row) => sum + (row.minutes ?? 0), 0)

/** How long the task's panes have run in this run, by the log. */
export function minutesRun(events: readonly Event[], task: Task['id'], now: Instant): number {
  let total = 0
  let since: number | null = null
  for (const event of events) {
    if (!('task' in event) || event.task !== task) continue
    if (event.kind === 'task.started') since = Number(event.at)
    else if ((event.kind === 'task.abandoned' || event.kind === 'task.limit_requeued') && since !== null) {
      total += Number(event.at) - since
      since = null
    }
  }
  return Math.max(0, total + (since === null ? 0 : Number(now) - since)) / MINUTE
}

const save = async (folder: string, record: ReviewRounds): Promise<void> => {
  const path = roundsPath(folder, record.pr)
  await mkdir(dirname(path), { recursive: true })
  await records.write(path, record)
}

/** The PR a filed review or fix is about, from its own row file. */
async function rowLink(folder: string, place: string, task: Task) {
  const row = rowsIn(await readText(join(folder, 'queue', place, String(task.id) + '.json')))
    .find((entry) => typeof entry === 'object' && entry !== null && Reflect.get(entry, 'name') === String(task.id))
  const reviews = linkOf(row, 'reviews')
  if (reviews !== null) return { kind: 'review' as const, ...reviews }
  const fixes = linkOf(row, 'fixes')
  return fixes === null ? null : { kind: 'fix' as const, ...fixes }
}

async function linkFor(folder: string, lane: string, task: Task) {
  return await rowLink(folder, lane, task) ?? await rowLink(folder, PENDING, task)
}

/** Resume a stop if the daemon filed the row before recording its abandonment. */
async function archivedStop(folder: string, state: RunState, task: Task) {
  const link = await rowLink(folder, ARCHIVE, task)
  if (link?.round === undefined) return null
  const record = await records.read(roundsPath(folder, link.pr))
  return record?.stops.some(stop => stop.run === String(state.runId) && stop.by === String(task.id) && stop.why === 'time')
    ? link : null
}

/** A record for a PR whose rows start with `task`. */
const recordFrom = (pr: string, task: Task, minutes: number | null, rows: ReviewRounds['rows'], name = String(task.id)): ReviewRounds => ({
  pr,
  author: {
    task: name, minutes, budget: minutes === null ? REVIEW_DOLLARS : Number(task.budget),
    lock: task.lock === null ? null : String(task.lock), cwd: task.cwd == null ? null : String(task.cwd),
    ...(task.project === undefined ? {} : { project: task.project }),
    ...(task.selfWork === true ? { selfWork: true } : {}),
    ...(minutes === null ? { class: 'code' } : {
      ...(task.class === undefined ? {} : { class: task.class }),
      ...(task.workKind === undefined ? {} : { workKind: task.workKind as ReviewRounds['author']['workKind'] }),
      ...(task.agent === undefined ? {} : { agent: task.agent as ReviewRounds['author']['agent'] }),
      ...(task.pools === undefined ? {} : { pools: [...task.pools] }),
      ...(task.fragments === undefined ? {} : { fragments: [...task.fragments] }),
    }),
  },
  rows,
  stops: [],
})

export type RoundsInput = {
  /** The instance folder, which holds `queue/` and `var/`. Absent files nothing. */
  readonly folder: string | undefined
  readonly state: RunState
  readonly task: Task
  readonly sentinel: Sentinel
  readonly events: readonly Event[]
  readonly now: Instant
  readonly runGit?: GitCommandRunner
}

/**
 * What `readSentinels` does about a PR before it appends a done sentinel's
 * `sentinel.seen`: file the review a code row's PR is owed, or the next row of
 * its rounds, and retire the finished row's file. It throws when a step failed,
 * and the sentinel stays unread for the next tick.
 */
export async function reviewsBeforeSeen(input: RoundsInput): Promise<void> {
  const { folder, state, task, sentinel, events, now } = input
  if (folder === undefined || state.lane === null) return
  const lane = String(state.lane)
  const link = await linkFor(folder, lane, task)
  if (link === null) {
    const filed = await fileReviewBeforeSeen(folder, state, task, sentinel.pr, events)
    if (filed === null || filed.kind === 'refused') return
    const path = roundsPath(folder, sentinel.pr!)
    if (await readText(path) !== null) return
    await save(folder, recordFrom(sentinel.pr!, task, minutesOf(task),
      [{ task: String(task.id), kind: 'code', after: null, minutes: minutesRun(events, task.id, now) }]))
    return
  }
  const step: Step = { folder, lane, state, task, now, runGit: input.runGit ?? timedGit }
  try {
    // A review filed before rounds were kept has no record: its own row stands in for the author's.
    const record = await records.read(roundsPath(folder, link.pr)) ?? recordFrom(link.pr, task, null, [], link.task)
    const known = rowOf(record, task) ?? { task: String(task.id), kind: link.kind, after: null, minutes: null }
    const verdict = sentinel.verdict === undefined ? undefined : passes(sentinel.verdict) ? 'merge' : 'changes'
    const ended: RoundRow = {
      ...known, minutes: minutesRun(events, task.id, now),
      ...(link.kind === 'fix' ? {} : { said: sentinel.outcome, ...(verdict === undefined ? {} : { verdict }) }),
    }
    const next: ReviewRounds = { ...record, rows: [...record.rows.filter((row) => row.task !== ended.task), ended] }
    // A step a dead daemon already took is on record: what it filed names this row.
    const taken = record.rows.some((row) => row.after === ended.task) || record.stops.some((stop) => stop.by === ended.task)
    if (!taken) {
      await save(folder, link.kind === 'fix' ? await afterFix(step, next, events)
        : verdict === 'changes' ? await afterChanges(step, next) : next)
    }
  } catch (error) {
    throw new Error(`could not file the next round of ${link.pr}: ${messageOf(error)}`, { cause: error })
  }
  await retireReviewBeforeSeen(folder, state, task)
}

/** A review asked for changes: file the next fix, or stop. */
async function afterChanges(step: Step, record: ReviewRounds): Promise<ReviewRounds> {
  if (record.stops.length > 0 || fixesIn(record) >= MAX_ROUNDS) return stopRounds(step, record, 'rounds')
  const round = fixesIn(record) + 1
  const names = rowNamesFor('fix', record.pr, `-r${round}`)
  const existing = await findFiledFix(step, record, names, round)
  const left = minutesLeft(record)
  if (existing === null && left !== null && left < 1) return stopRounds(step, record, 'time')
  const minutes = left ?? FIX_PLAN_MINUTES
  const filed = existing ?? await fileFix(step, record, names, round, minutes, fixBrief(record, round, minutes))
  return { ...record, rows: [...record.rows, { task: filed, kind: 'fix', after: String(step.task.id), minutes: null }] }
}

/** The queue write can survive a failed record write. Keep the fix already promised to this review. */
async function findFiledFix(step: Step, record: ReviewRounds, names: readonly string[], round: number): Promise<string | null> {
  for (const name of names) {
    for (const place of [step.lane, PENDING, ARCHIVE]) {
      const rows = rowsIn(await readText(join(step.folder, 'queue', place, `${name}.json`)))
      if (rows.some((row) => {
        if (typeof row !== 'object' || row === null || Reflect.get(row, 'name') !== name) return false
        const link = linkOf(row, 'fixes')
        return link !== null && link.round === round && link.task === record.author.task &&
          canonicalPr(link.pr) === canonicalPr(record.pr)
      })) return name
    }
  }
  return null
}

/** A fix is done: file the one review of it. */
async function afterFix(step: Step, record: ReviewRounds, events: readonly Event[]): Promise<ReviewRounds> {
  const number = record.rows.filter((row) => row.kind === 'fix' || row.kind === 'carried').length
  const filed = await fileReviewOnce({
    folder: step.folder, lane: step.lane, task: step.task, pr: record.pr, authorModel: authorModelOf(events, step.task.id),
    tiers: step.state.reviewTiers, round: { number, asked: lastAsked(record) },
  })
  if (filed.kind === 'refused') return stopRounds(step, record, 'no-reviewer')
  const task = nameAt(filed.path)
  return { ...record, rows: [...record.rows, { task, kind: 'review', after: String(step.task.id), minutes: null }] }
}

const nameAt = (path: string): string => path.slice(path.lastIndexOf('/') + 1, -'.json'.length)

const lastAsked = (record: ReviewRounds): string =>
  record.rows.findLast((row) => row.kind === 'review' && row.said !== undefined)?.said ?? 'No finished review is on record.'

async function fileFix(
  step: Step, record: ReviewRounds, names: readonly string[], round: number, minutes: number, brief: string, later?: string,
): Promise<string> {
  const { author } = record
  const filed = await fileRow({
    folder: step.folder, lane: step.lane, pr: record.pr, names, brief,
    row: (name, path) => ({
      name,
      ...(author.class === undefined ? {} : { class: author.class }),
      ...(author.workKind === undefined ? {} : { work_kind: author.workKind }),
      brief: path,
      ...(author.cwd === null ? {} : { cwd: author.cwd }),
      budget_minutes: minutes,
      plan_minutes: Math.min(minutes, FIX_PLAN_MINUTES),
      cost_budget: author.budget,
      lock: author.lock,
      ...(author.project === undefined ? {} : { project: author.project }),
      ...(author.selfWork === undefined ? {} : { self_work: author.selfWork }),
      ...(author.agent === undefined ? {} : { agent: author.agent }),
      ...(author.pools === undefined ? {} : { pools: author.pools }),
      ...(author.fragments === undefined ? {} : { fragments: author.fragments }),
      fixes: { task: author.task, pr: record.pr, round },
      ...(later === undefined ? {} : { filed_by_run: later }),
    }),
  })
  if (filed.kind === 'refused') throw new Error(filed.why)
  return nameAt(filed.path)
}

const REASONS: Readonly<Record<Stop['why'], string>> = {
  rounds: `its review still asks for changes after ${MAX_ROUNDS} rounds`,
  time: 'the time of the row that opened it is spent',
  'no-reviewer': 'no model ranks above the one that wrote its last fix',
}

/** Push what is done, leave one row for a later run the first time, and put the stop on record. */
async function stopRounds(step: Step, record: ReviewRounds, why: Stop['why']): Promise<ReviewRounds> {
  const run = String(step.state.runId)
  const { message: push, closed } = await pushDone(record, step.runGit)
  const round = fixesIn(record) + 1
  const names = rowNamesFor('open', record.pr)
  let left: string | null = null
  if (record.stops.length === 0) {
    left = await findFiledFix(step, record, names, round)
    if (left === null && !closed) {
      left = await fileFix(step, record, names, round, record.author.minutes ?? FIX_PLAN_MINUTES, openBrief(record, why, push), run)
    }
  }
  const by = String(step.task.id)
  return {
    ...record,
    rows: left === null ? record.rows : [...record.rows, { task: left, kind: 'carried', after: by, minutes: null }],
    stops: [...record.stops, { by, at: new Date(Number(step.now)).toISOString(), run, why, left, push }],
  }
}

const timedGit: GitCommandRunner = (command, args, cwd) => new Promise((resolve) => {
  execFile(command, [...args], {
    cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }, (error, stdout, stderr) => {
    const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
    resolve({ code, stdout, stderr: error?.killed === true ? `command took longer than ${GIT_TIMEOUT_MS / 1000} s` : stderr || (error?.message ?? '') })
  })
})

/** Resolve the PR before touching its branch. Only an open, same-repository PR can be pushed. */
async function pushDone(record: ReviewRounds, runGit: GitCommandRunner): Promise<{ message: string; closed: boolean }> {
  const { cwd } = record.author
  const pr = /^([a-z0-9_.-]+\/[a-z0-9_.-]+)#(\d+)$/.exec(canonicalPr(record.pr))
  const skip = (why: string, closed = false) => ({ message: cleanGitDiagnostic(`Nothing was pushed: ${why}`), closed })
  if (cwd === null || pr === null) return skip('the folder or the PR is not known.')
  const [, repo, number] = pr
  const url = `https://github.com/${repo}/pull/${number}`
  try {
    const result = await runGit('gh', ['pr', 'view', url, '--json', 'url,state,headRefName,headRefOid,isCrossRepository'], cwd)
    if (result.code !== 0) return skip('the PR state could not be verified.')
    const info = JSON.parse(result.stdout) as Record<string, unknown>
    if (typeof info.url !== 'string' || canonicalPr(info.url) !== canonicalPr(record.pr)) return skip('the PR identity could not be verified.')
    if (info.state === 'CLOSED' || info.state === 'MERGED') return skip('the PR is no longer open.', true)
    const { headRefName, headRefOid } = info
    if (info.state !== 'OPEN' || info.isCrossRepository !== false ||
      typeof headRefName !== 'string' || typeof headRefOid !== 'string' || !/^[a-f0-9]{40}$/.test(headRefOid)) {
      return skip('the open PR head could not be verified in the same repository.')
    }

    const git = (...args: string[]) => runGit('git', args, cwd)
    const ask = async (...args: string[]): Promise<string | null> => {
      const result = await git(...args)
      return result.code === 0 ? result.stdout.trim() : null
    }
    const ref = `refs/heads/${headRefName}`
    const branch = await ask('symbolic-ref', '--quiet', 'HEAD')
    if (branch !== ref) return skip(`branch ${branch?.slice('refs/heads/'.length) ?? '(detached)'} could not be matched to the PR.`)
    const remote = await ask('remote', 'get-url', '--push', '--all', 'origin')
    const remoteRepo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?$/i.exec(remote ?? '')?.[1]
    if (remoteRepo?.toLowerCase() !== repo || remote === null) return skip('the origin push destination could not be matched to the PR repository.')
    const published = await ask('ls-remote', '--exit-code', '--refs', remote, ref)
    if (published !== `${headRefOid}\t${ref}`) return skip('the PR branch is missing or its remote tip has changed.')
    const tip = await ask('rev-parse', '--verify', 'HEAD')
    if (tip === null || (await git('--no-replace-objects', 'merge-base', '--is-ancestor', headRefOid, tip)).code !== 0) {
      return skip('the local tip is not a fast-forward of the PR head.')
    }

    // Pin both tips. The lease prevents a deletion or update between ls-remote
    // and push from being overwritten, and the ancestry check permits only a fast-forward.
    const pushed = tip === headRefOid ? null
      : await git('push', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${ref}:${headRefOid}`, remote, `${tip}:${ref}`)
    const dirty = (await ask('status', '--porcelain') ?? '').split('\n').filter(Boolean).map((line) => line.trim().replace(/^\S+\s+/, ''))
    const said = pushed === null ? `Branch ${headRefName} was already pushed.`
      : pushed.code === 0 ? `Pushed branch ${headRefName}.`
        : `Branch ${headRefName} could not be pushed: ${gitCommandDetail(pushed)}`
    return { message: cleanGitDiagnostic(dirty.length === 0 ? said : `${said} Not committed in ${cwd}: ${dirty.join(', ')}.`), closed: false }
  } catch (error) {
    return skip(messageOf(error))
  }
}

const FINISH = 'Push your commits to the PR\'s branch before you write your sentinel, and name the PR in its `pr`. Do not merge the PR, and do not review your own work: the daemon files the review.'

const fixBrief = (record: ReviewRounds, round: number, minutes: number): string => `${[
  `# Fix ${record.author.task}, round ${round} of ${MAX_ROUNDS}`,
  '',
  `The review of PR ${record.pr} asks for changes. Check out its branch and make these changes, and no others:`,
  '',
  lastAsked(record),
  '',
  `You have ${Math.floor(minutes)} minutes. The daemon stops this row then, so push each change once it works.`,
  FINISH,
].join('\n')}\n`

const openBrief = (record: ReviewRounds, why: Stop['why'], push: string): string => `${[
  `# Finish ${record.author.task}`,
  '',
  `The review rounds of PR ${record.pr} stopped: ${REASONS[why]}. Check out its branch and finish what is open.`,
  '',
  '## What is open',
  '',
  lastAsked(record),
  '',
  ...(record.rows.some((row) => row.kind === 'fix') ? [
    '## Rounds so far', '',
    ...record.rows.filter((row) => row.kind !== 'code').map((row) =>
      `- ${row.task}: ${row.minutes === null ? 'did not finish' : `${Math.round(row.minutes)} min`}${row.kind === 'review' ? `, ${row.verdict ?? 'no verdict'}` : ''}`),
    '',
  ] : []),
  push,
  '',
  FINISH,
].join('\n')}\n`

type RunningRow = RunState['running'][number]

export type SpentRowInput = {
  readonly folder: string | undefined
  readonly state: RunState
  readonly row: RunningRow
  readonly now: Instant
  readonly append: (event: EventDraft) => Promise<unknown>
  readonly events?: () => Promise<readonly Event[]>
  readonly cleanupTask?: (name: string, pane: PaneId, confirmClosed: (pane: PaneId) => void) => Promise<void>
  readonly paneStopped: (panes: readonly PaneId[], confirmed: PaneId | undefined) => Promise<boolean>
  readonly reportUnconfirmed?: (task: Task['id'], message: string) => Promise<void>
  /** Reads any new sentinel, and says whether the row finished: a finish always wins over the stop. */
  readonly finished: () => Promise<boolean>
  readonly runGit?: GitCommandRunner
}

/**
 * Stop a fix, or the review of one, that is still running at the end of its
 * minutes: close its pane, stop the PR's rounds, and abandon it, which releases
 * its lock in the log. A busy pane would otherwise keep the lock for as long as
 * it paints. An unconfirmed close keeps the row and its lock for another tick.
 */
export async function stopSpentRow(input: SpentRowInput): Promise<'unspent' | 'pending' | 'ended'> {
  const { folder, state, row, now } = input
  const { task } = row
  if (folder === undefined || state.lane === null || Number(now) - Number(row.since) < Number(task.minutes)) return 'unspent'
  const lane = String(state.lane)
  const link = await linkFor(folder, lane, task) ?? await archivedStop(folder, state, task)
  // The first review has no round: it is the PR's one review, and it runs as it always has.
  if (link?.round === undefined) return 'unspent'
  const operation = 'stop expired review round'
  const history = await input.events?.() ?? []
  const lastStart = history.findLastIndex(event =>
    (event.kind === 'task.started' || event.kind === 'task.adopted') && event.task === task.id)
  const rowEvents = history.slice(lastStart + 1)
  const recovered = rowEvents.findLastIndex(event =>
    event.kind === 'daemon.fault_recovered' && event.operation === operation && event.task === task.id)
  const failures = rowEvents.slice(recovered + 1).filter((event): event is Extract<Event, { kind: 'daemon.fault_observed' }> =>
    event.kind === 'daemon.fault_observed' && event.operation === operation && event.task === task.id)
  const clear = async (message: string): Promise<void> => {
    if (failures.length > 0) await input.append({ at: now, kind: 'daemon.fault_recovered', operation, task: task.id, message })
  }
  if (await input.finished()) {
    await clear('The expired review row finished.')
    return 'ended'
  }
  const panes = [...new Set(failures.flatMap(event => event.panes ?? []))].map(paneId)
  try {
    let confirmed: PaneId | undefined
    await input.cleanupTask?.(String(task.id), row.pane, pane => { confirmed = pane })
    if (!await input.paneStopped(panes, confirmed)) throw new Error('the expired task pane is still open')
    if (await input.finished()) {
      await clear('The expired review row finished.')
      return 'ended'
    }
    const record = await records.read(roundsPath(folder, link.pr))
    if (record !== null) await stopRow({ folder, lane, state, task, now, runGit: input.runGit ?? timedGit }, record, row)
    await archiveRow(folder, lane, String(task.id))
  } catch (error) {
    const message = messageOf(error)
    const possiblePanes = error instanceof HerdrClosePending ? error.panes : undefined
    if (!failures.some(event => event.message === message)) {
      await input.append({
        at: now, kind: 'daemon.fault_observed', operation, task: task.id, message,
        ...(possiblePanes === undefined ? {} : { panes: possiblePanes }),
      })
    }
    if (error instanceof UnconfirmedHerdrPane && !rowEvents.some(event => event.kind === 'prompt.putting' &&
      event.prompt === 'agent-blocked' &&
      (event.slots?.['expiredReviewTask'] === String(task.id) || event.slots?.['unconfirmedTaskPane'] === String(task.id)))) {
      await input.reportUnconfirmed?.(task.id, message)
    }
    return 'pending'
  }
  await clear('The expired review row closed and its rounds stopped.')
  await abandonTask({
    task: task.id, pane: row.pane, state, why: 'budget-exceeded', lastSignal: { kind: 'went-working', at: row.since }, now,
    append: input.append,
  })
  return 'ended'
}

async function stopRow(step: Step, record: ReviewRounds, row: RunningRow): Promise<void> {
  if (record.stops.some((stop) => stop.by === String(step.task.id))) return
  await save(step.folder, await stopRounds(step, {
    ...record,
    rows: record.rows.map((entry) => entry.task === String(step.task.id)
      ? { ...entry, minutes: (Number(step.now) - Number(row.since)) / MINUTE } : entry),
  }, 'time'))
}

/** The stopped row's file, out of the lane so no later run starts it beside the row left in its place. */
async function archiveRow(folder: string, lane: string, name: string): Promise<void> {
  const path = join(folder, 'queue', lane, `${name}.json`)
  if (await readText(path) !== null) await archiveFile(join(folder, 'queue'), ARCHIVE, path)
}

/** One recap line for each PR whose rounds `run` stopped. A record that will not read is named, never dropped. */
export async function stoppedRoundLines(folder: string, run: string): Promise<readonly { readonly what: string }[]> {
  const names = (await readdir(recordsDir(folder)).catch(() => [] as string[])).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort()
  const lines: { what: string }[] = []
  for (const name of names) {
    try {
      const record = await records.read(join(recordsDir(folder), name))
      const stop = record?.stops.findLast((entry) => entry.run === run)
      if (record === null || stop === undefined) continue
      const left = stop.left === null ? 'No further row was filed.' : `Row ${stop.left} is left for a later run.`
      lines.push({ what: `Review rounds stopped on ${record.pr}: ${REASONS[stop.why]}. ${left} Open: ${lastAsked(record)} ${stop.push}` })
    } catch (error) {
      lines.push({ what: `A review-round record could not be read: ${messageOf(error)}` })
    }
  }
  return lines
}

/** Whether a verdict lets the work go on, in either spelling. */
export const passes = (verdict: NonNullable<Sentinel['verdict']>): boolean => verdict === 'PASS' || verdict === 'merge'

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
