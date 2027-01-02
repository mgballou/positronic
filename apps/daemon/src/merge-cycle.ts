/**
 * The merge policy in production: the daemon's merge cycle for finished rows.
 *
 * Each cycle reads GitHub for every finished row that has a pull request, then
 * hands the facts to `completeLaneMergeCycle`. Only a row whose checks passed,
 * whose dependencies are merged, whose branch sits on the current base and (under
 * `after-review`) whose head carries a fresh review is merged, one row per repository
 * per cycle, because each merge moves the base. With no `merge` block the cycle makes
 * no GitHub call; with a block that omits a row's repository it makes only the
 * `gh repo view` that names the repository, and never reads or merges a pull request.
 */
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import type { RunState, Task } from '../../../packages/deciding/src/index.js'
import {
  REVIEW_MARKER,
  cleanGitDiagnostic,
  completeLaneMergeCycle,
  mergeSettingFor,
  readText,
  replaceFile,
  reviewStateOf,
} from '../../../packages/runtime/src/index.js'
import type {
  BranchPreparer,
  CheckResult,
  Comment,
  MergeCommandRunner,
  MergeRuleQueueRow,
  MergeSettings,
  Review,
  ReviewState,
} from '../../../packages/runtime/src/index.js'
import { advanceRepair, includeDependents, recordRepairFailure, repairFinished, repairFor } from './repair-row.js'
import type { RepairPlan } from './repair-row.js'
import { runGh } from './path-gate.js'
import type { GhRunner } from './path-gate.js'

export { REVIEW_MARKER, reviewStateOf }
export type { Comment, Review }

/** A pull request as the cycle needs it; `null` from the reader means the branch has none. */
export type HostedPullRequest = {
  readonly number: number
  readonly state: 'OPEN' | 'MERGED' | 'CLOSED'
  readonly headSha: string
  readonly baseBranch: string
  readonly check: CheckResult
  readonly review: ReviewState
}

/** Everything the cycle reads from GitHub. A rejected read holds the row; it never merges on a guess. */
export type HostedReader = {
  readonly repoFor: (cwd: string) => Promise<{ readonly repo: string; readonly defaultBranch: string }>
  readonly pullRequest: (repo: string, branch: string) => Promise<HostedPullRequest | null>
  /** Check runs attached to the repository's current base before a row starts. */
  readonly baselineCheck?: (cwd: string) => Promise<{ readonly baseBranch: string; readonly result: CheckResult; readonly sha?: string }>
  /** The latest checks on one commit, for a base that failed before and may have passed since. */
  readonly checkOf?: (repo: string, sha: string) => Promise<CheckResult>
  /** How many commits `base` has that `headSha` lacks. */
  readonly behindBy: (repo: string, base: string, headSha: string) => Promise<number>
}

/** Reads the branch a finished row's directory has checked out. */
export type BranchReader = (cwd: string) => Promise<string | null>

export const realBranchReader: BranchReader = (cwd) =>
  new Promise((resolve) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 20_000 }, (error, stdout) => {
      const branch = stdout.trim()
      resolve(error === null && branch !== '' && branch !== 'HEAD' ? branch : null)
    })
  })


type Rollup = {
  readonly head_sha?: string
  readonly status?: string
  readonly conclusion?: string
  readonly state?: string
}

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const WAITING = new Set(['PENDING', 'EXPECTED'])

/** No reported check is not a green one, and neither is a set in which every check was skipped. */
export function checkResultOf(rollup: readonly Rollup[]): CheckResult {
  let pending = false
  let ran = false
  for (const entry of rollup) {
    if (entry.state !== undefined) {
      if (WAITING.has(entry.state)) pending = true
      else if (entry.state !== 'SUCCESS') return 'failed'
      else ran = true
      continue
    }
    if (entry.status !== 'COMPLETED') pending = true
    else if (!PASSING.has(entry.conclusion ?? '')) return 'failed'
    else if (entry.conclusion !== 'SKIPPED') ran = true
  }
  return pending || !ran ? 'pending' : 'passed'
}

function parseJson(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('gh returned no object')
  return value as Record<string, unknown>
}

const asList = <T>(value: unknown): readonly T[] => (Array.isArray(value) ? (value as T[]) : [])

/** The reader the daemon uses: `gh`, with the same runner every other daemon read of GitHub takes. */
export function ghHostedReader(run: GhRunner = runGh, cwd = process.cwd()): HostedReader {
  const repos = new Map<string, { readonly repo: string; readonly defaultBranch: string }>()
  const checkRuns = async (repo: string, ref: string, directory: string): Promise<readonly Rollup[]> =>
    asList<Rollup>(parseJson(await run(['api', `repos/${repo}/commits/${ref}/check-runs`], directory))['check_runs'])
  return {
    async repoFor(directory) {
      const known = repos.get(directory)
      if (known !== undefined) return known
      const view = parseJson(await run(['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], directory))
      const branch = (view['defaultBranchRef'] as { name?: unknown } | null | undefined)?.name
      if (typeof view['nameWithOwner'] !== 'string' || typeof branch !== 'string') {
        throw new Error('gh repo view named no repository or default branch')
      }
      const found = { repo: view['nameWithOwner'], defaultBranch: branch }
      repos.set(directory, found)
      return found
    },
    async pullRequest(repo, branch) {
      let out: string
      try {
        out = await run(['pr', 'view', branch, '--repo', repo, '--json',
          'number,state,isDraft,headRefOid,baseRefName,statusCheckRollup,reviews,comments'], cwd)
      } catch (error) {
        const text = [
          error instanceof Error ? error.message : String(error),
          typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : '',
        ].join('\n')
        if (/no pull requests? found/i.test(text)) return null
        throw error
      }
      const pr = parseJson(out)
      const { number, state, headRefOid, baseRefName } = pr
      if (typeof number !== 'number' || typeof headRefOid !== 'string' || typeof baseRefName !== 'string' ||
          (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED')) {
        throw new Error('gh pr view returned an incomplete pull request')
      }
      return {
        number,
        state,
        headSha: headRefOid,
        baseBranch: baseRefName,
        // A draft cannot merge, and a refused merge would stall every row behind it.
        check: pr['isDraft'] === true ? 'pending' : checkResultOf(asList<Rollup>(pr['statusCheckRollup'])),
        review: reviewStateOf(asList<Review>(pr['reviews']), asList<Comment>(pr['comments']), headRefOid),
      }
    },
    async baselineCheck(directory) {
      const { repo, defaultBranch } = await this.repoFor(directory)
      const runs = await checkRuns(repo, defaultBranch, directory)
      const sha = runs[0]?.head_sha
      return { baseBranch: defaultBranch, result: checkResultOf(runs), ...(sha === undefined ? {} : { sha }) }
    },
    checkOf: async (repo, sha) => checkResultOf(await checkRuns(repo, sha, cwd)),
    async behindBy(repo, base, headSha) {
      const compare = parseJson(await run(['api', `repos/${repo}/compare/${base}...${headSha}`], cwd))
      const behind = compare['behind_by']
      if (typeof behind !== 'number') throw new Error('gh compare returned no behind_by')
      return behind
    },
  }
}

/** A row's base check, read before it started. `sha` is the commit it ran on; an older record has none. */
export type Baseline = { readonly phase: 'baseline'; readonly result: CheckResult; readonly sha?: string }

const isBaseline = (entry: unknown): entry is Baseline => typeof entry === 'object' && entry !== null &&
  'phase' in entry && entry.phase === 'baseline' && 'result' in entry &&
  (entry.result === 'pending' || entry.result === 'passed' || entry.result === 'failed') &&
  (!('sha' in entry) || typeof entry.sha === 'string')

/** The journal keeps this many of the latest cycles. */
const JOURNAL_LINES = 2000

/** The run's merge-cycle files: the stops it recorded, and a journal of every cycle that looked at a row. */
export type MergeCycleStore = {
  /** The branch each row first showed, kept so a later checkout in the same directory cannot change which pull request the row means. */
  readonly branches: () => Promise<Readonly<Record<string, string>>>
  readonly recordBranch: (row: string, branch: string) => Promise<void>
  readonly baselines?: () => Promise<Readonly<Record<string, Baseline>>>
  /** The first record of a row stands, except that a failed one gives way to a pass on its commit. */
  readonly recordBaseline?: (row: string, result: CheckResult, sha?: string) => Promise<void>
  readonly repairs?: () => Promise<RepairPlan[]>
  readonly saveRepair?: (plan: RepairPlan) => Promise<void>
  readonly stopped: () => Promise<readonly string[]>
  readonly recordStops: (rows: readonly string[]) => Promise<void>
  readonly journal: (entry: Readonly<Record<string, unknown>>) => Promise<void>
}

export function fileMergeCycleStore(stateRootPath: string, instance: string, run: string): MergeCycleStore {
  const directory = join(stateRootPath, instance, 'merge-cycle')
  const stopsPath = join(directory, `${run}.stops.json`)
  const read = async (): Promise<{ stopped: Set<string>; repairs: RepairPlan[] }> => {
    const text = await readText(stopsPath)
    if (text === null) return { stopped: new Set(), repairs: [] }
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || !('stopped' in value) || !Array.isArray(value.stopped) ||
        !value.stopped.every((id) => typeof id === 'string')) {
      throw new Error(`Unreadable merge-cycle stops: ${stopsPath}`)
    }
    const repairs = 'repairs' in value ? value.repairs : []
    if (!Array.isArray(repairs) || !repairs.every(plan => typeof plan?.id === 'string' &&
      Array.isArray(plan.rechain) && Array.isArray(plan.completed))) throw new Error('Unreadable repair plans')
    return { stopped: new Set(value.stopped), repairs }
  }
  const write = async (stopped: Set<string>, repairs: RepairPlan[]) => {
    await mkdir(dirname(stopsPath), { recursive: true })
    await replaceFile(stopsPath, JSON.stringify({ version: 1, stopped: [...stopped].sort(), repairs }, null, 2) + '\n')
  }
  const branchesPath = join(directory, `${run}.branches.json`)
  const baselinesPath = join(directory, `${run}.baselines.json`)
  const readBranches = async (): Promise<Record<string, string>> => {
    const text = await readText(branchesPath)
    if (text === null) return {}
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value) ||
        !Object.values(value).every((branch) => typeof branch === 'string')) {
      throw new Error(`Unreadable merge-cycle branches: ${branchesPath}`)
    }
    return value as Record<string, string>
  }
  const readBaselines = async (): Promise<Record<string, Baseline>> => {
    const text = await readText(baselinesPath)
    if (text === null) return {}
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value) ||
        !Object.values(value).every(isBaseline)) {
      throw new Error(`Unreadable merge-cycle baselines: ${baselinesPath}`)
    }
    return value as Record<string, Baseline>
  }
  return {
    branches: readBranches,
    async recordBranch(row, branch) {
      const next = { ...await readBranches(), [row]: branch }
      await mkdir(directory, { recursive: true })
      await replaceFile(branchesPath, `${JSON.stringify(next, null, 2)}\n`)
    },
    baselines: readBaselines,
    async recordBaseline(row, result, sha) {
      const current = await readBaselines()
      const had = current[row]
      if (had !== undefined && !(had.result === 'failed' && result === 'passed' && had.sha !== undefined && had.sha === sha)) return
      const next: Baseline = { phase: 'baseline', result, ...(sha === undefined ? {} : { sha }) }
      await mkdir(directory, { recursive: true })
      await replaceFile(baselinesPath, `${JSON.stringify({ ...current, [row]: next }, null, 2)}\n`)
    },
    stopped: async () => [...(await read()).stopped],
    repairs: async () => (await read()).repairs,
    async saveRepair(plan) {
      const { stopped, repairs } = await read()
      const prior = repairs.find(item => item.id === plan.id)
      for (const id of plan.completed) if (!prior?.completed.includes(id)) stopped.delete(id)
      await write(stopped, [...repairs.filter(item => item.id !== plan.id), plan])
    },
    async recordStops(rows) {
      const { stopped, repairs } = await read()
      for (const row of rows) stopped.add(row)
      await write(stopped, repairs)
    },
    async journal(entry) {
      const path = join(directory, `${run}.jsonl`)
      const kept = ((await readText(path)) ?? '').split('\n').filter(Boolean).slice(-(JOURNAL_LINES - 1))
      await mkdir(directory, { recursive: true })
      await replaceFile(path, `${[...kept, JSON.stringify(entry)].join('\n')}\n`)
    },
  }
}

export type MergeCycleInput = {
  /** Inspect and persist the final repair decisions without executing hosted writes. */
  readonly recapOnly?: boolean
  readonly folder?: string
  readonly prepareBranch?: BranchPreparer
  readonly state: RunState
  readonly merge: MergeSettings | undefined
  readonly hosted: HostedReader
  readonly branchOf: BranchReader
  readonly store: MergeCycleStore
  readonly run: MergeCommandRunner
  readonly now: () => number
  /** True once the run has stopped or the daemon is closing. Read again just before any merge command. */
  readonly halted?: () => boolean
}

export type MergeCycleReport =
  | { readonly skipped: 'no-merge-config' | 'run-stopped' | 'no-finished-rows' }
  | { readonly repos: readonly string[]; readonly merged: readonly string[]; readonly repairSignals: readonly { readonly failedRowId: string; readonly baseBranch: string }[] }

export type FinishedRow = {
  readonly task: Task
  readonly cwd: string
  readonly repo: string
  readonly defaultBranch: string
  readonly branch: string
  readonly pr: HostedPullRequest | null
}

/**
 * The branch a row finished on, read once. Rows may share a checkout, so a later
 * read would name another row's branch and merge that row's work under this row's
 * checks. A shared directory has no branch of its own to read, and a numeric name
 * would be read by `gh` as a pull request number.
 */
async function firstBranch(
  input: MergeCycleInput,
  task: Task,
  cwd: string,
  directoryUsers: ReadonlyMap<string, number>,
  branches: Record<string, string>,
): Promise<string> {
  if ((directoryUsers.get(resolve(cwd)) ?? 0) > 1) throw new Error('the row shares its directory with another row, so its branch is unknown')
  const branch = await input.branchOf(cwd)
  if (branch === null) throw new Error('the row directory has no branch checked out')
  if (/^#?[+-]?\d+$/.test(branch)) throw new Error('a numeric branch name reads as a pull request number')
  await input.store.recordBranch(String(task.id), branch)
  branches[String(task.id)] = branch
  return branch
}

const afterOf = (task: Task): readonly string[] =>
  (task.preconditions ?? []).flatMap((condition) => (condition.kind === 'after' || condition.kind === 'after-pass' ? condition.tasks.map(String) : []))

/** The rows that finished: their sentinel was read, and they have a directory to look in. */
function finishedTasks(state: RunState): readonly Task[] {
  const finished = new Set(state.sentinels.filter((record) => record.unreadable === undefined).map((record) => String(record.task)))
  return state.queue.filter((task) => finished.has(String(task.id)) && state.started.includes(task.id) && task.cwd != null)
}

/** On the default branch and not behind it. Checks that did not pass are not worth the extra read. */
async function baseIsCurrent(
  input: MergeCycleInput,
  repo: string,
  defaultBranch: string,
  pr: HostedPullRequest,
  unread: (why: string) => void,
): Promise<boolean> {
  if (pr.baseBranch !== defaultBranch) return false
  if (pr.check !== 'passed') return true
  try {
    return (await input.hosted.behindBy(repo, defaultBranch, pr.headSha)) === 0
  } catch (error) {
    unread(reasonOf(error))
    return false
  }
}

const reasonOf = (error: unknown): string => cleanGitDiagnostic(error instanceof Error ? error.message : String(error))

const rowsPerDirectory = (state: RunState): ReadonlyMap<string, number> => {
  const users = new Map<string, number>()
  for (const task of state.queue) {
    if (task.cwd != null) users.set(resolve(String(task.cwd)), (users.get(resolve(String(task.cwd))) ?? 0) + 1)
  }
  return users
}

type RepoGroup = { defaultBranch: string; rows: FinishedRow[]; merged: FinishedRow[] }

/**
 * Read each finished row's pull request. A stop or shutdown ends the reading at
 * the next read: each one can take up to 20 s.
 */
async function readFinishedRows(
  input: MergeCycleInput,
  tasks: readonly Task[],
): Promise<{ byRepo: Map<string, RepoGroup>; unread: { row: string; why: string }[] }> {
  const branches = { ...await input.store.branches() }
  const directoryUsers = rowsPerDirectory(input.state)
  const byRepo = new Map<string, RepoGroup>()
  const unread: { row: string; why: string }[] = []
  const halted = (): boolean => input.halted?.() === true

  for (const task of tasks) {
    if (halted()) break
    const cwd = String(task.cwd)
    try {
      const { repo, defaultBranch } = await input.hosted.repoFor(cwd)
      if (mergeSettingFor(input.merge, repo) === undefined) continue
      if (halted()) break
      const branch = branches[String(task.id)] ?? await firstBranch(input, task, cwd, directoryUsers, branches)
      if (halted()) break
      const pr = await input.hosted.pullRequest(repo, branch)

      const group = byRepo.get(repo) ?? { defaultBranch, rows: [], merged: [] }
      byRepo.set(repo, group)
      if (pr?.state === 'MERGED') group.merged.push({ task, cwd, repo, defaultBranch, branch, pr })
      else if (pr === null || pr.state === 'OPEN') group.rows.push({ task, cwd, repo, defaultBranch, branch, pr })
    } catch (error) {
      unread.push({ row: String(task.id), why: reasonOf(error) })
    }
  }
  return { byRepo, unread }
}

/**
 * The row's recorded base check, with a failed one read again on the same commit: a flaky check that has
 * passed since needs no repair. While the commit cannot be read or its checks run again, the row only waits.
 */
async function currentBaseline(
  input: MergeCycleInput, id: string, repo: string, recorded: Baseline | undefined, unread: (why: string) => void,
): Promise<Baseline | undefined> {
  if (recorded?.result !== 'failed' || recorded.sha === undefined || input.hosted.checkOf === undefined) return recorded
  try {
    const result = await input.hosted.checkOf(repo, recorded.sha)
    if (result === 'passed') await input.store.recordBaseline?.(id, result, recorded.sha)
    return { ...recorded, result }
  } catch (error) {
    unread(reasonOf(error))
    return { ...recorded, result: 'pending' }
  }
}

/** Translate the hosted and repair facts into the inputs accepted by the merge rules. */
async function mergeRows(
  input: MergeCycleInput,
  group: RepoGroup,
  repairId: string,
  plan: RepairPlan | undefined,
  plans: readonly RepairPlan[],
  stopped: ReadonlySet<string>,
  baselines: Readonly<Record<string, Baseline>>,
  unread: { row: string; why: string }[],
): Promise<MergeRuleQueueRow[]> {
  const repairReady = plan !== undefined && !plan.reason && repairFinished(input, plan.id)
  const pending = plan && plan.rechain.filter(row => !plan.completed.includes(row.id))
  const rows: MergeRuleQueueRow[] = []
  for (const { task, branch, pr, repo } of group.rows) {
    if (input.halted?.() === true) return []
    const id = String(task.id)
    const resumed = plan?.completed.includes(id)
    const isRepair = id === repairId || plans.some(item => item.id === id)
    if (isRepair && (id !== repairId || !repairReady || pending?.length)) continue
    const missed = (why: string): void => { unread.push({ row: id, why }) }
    // Once a repair is under way for the row, a later pass does not call it off.
    const settled = stopped.has(id) || plan?.rechain.some(row => row.id === id) === true
    const baseline = resumed || isRepair ? undefined
      : settled ? baselines[id] : await currentBaseline(input, id, repo, baselines[id], missed)
    const baseCurrent = (!resumed || repairReady) && pr !== null && await baseIsCurrent(input, repo, group.defaultBranch, pr, missed)
    rows.push({
      id, branch,
      after: (resumed && plan?.rechain.find(row => row.id === id)?.after) || afterOf(task),
      check: baseline && baseline.result !== 'passed' ? baseline : { phase: 'row', result: pr?.check ?? 'pending' },
      review: pr?.review ?? 'absent',
      baseCurrent,
      stopped: stopped.has(id) || (pending?.some(row => row.id === id) === true) ||
        (plan?.reason !== undefined && plan.rechain.some(row => row.id === id)),
      ...(pr === null ? {} : { headSha: pr.headSha }),
    })
  }
  return rows
}

/**
 * Run one cycle. Nothing here throws on a failed GitHub read: the row waits for
 * the next cycle, and the journal says why.
 */
export async function runMergeCycle(input: MergeCycleInput): Promise<MergeCycleReport> {
  if (input.state.stopped !== null && !input.recapOnly) return { skipped: 'run-stopped' }
  if (Object.keys(input.merge ?? {}).length === 0) return { skipped: 'no-merge-config' }
  const plans = await input.store.repairs?.() ?? []
  for (const plan of plans) await recordRepairFailure(input, plan)
  const tasks = finishedTasks(input.state)
  if (tasks.length === 0 && plans.length === 0) return { skipped: 'no-finished-rows' }

  const stopped = new Set(await input.store.stopped())
  const baselines = await input.store.baselines?.() ?? {}
  const { byRepo, unread } = await readFinishedRows(input, tasks)

  for (const plan of plans) {
    if (!byRepo.has(plan.repo) && mergeSettingFor(input.merge, plan.repo) !== undefined) {
      byRepo.set(plan.repo, { defaultBranch: plan.baseBranch, rows: [], merged: [] })
    }
  }
  const mergedNow: string[] = []
  const repairSignals: { failedRowId: string; baseBranch: string }[] = []
  for (const [repo, group] of byRepo) {
    const repair = repairFor(String(input.state.runId), repo, group.defaultBranch)
    const plan = plans.find(item => item.id === repair.id)
    if (plan) includeDependents(plan, group.rows)
    const rows = await mergeRows(input, group, repair.id, plan, plans, stopped, baselines, unread)
    if (rows.length === 0 && !plan) continue

    let queued = false
    const result = await completeLaneMergeCycle({
      repo,
      ...(input.merge === undefined ? {} : { merge: input.merge }),
      baseBranch: group.defaultBranch,
      rows,
      merged: group.merged.map(row => String(row.task.id)),
      serial: true,
      recordStops: (ids) => input.store.recordStops(ids),
      run: (command, args) => {
        // Reading many rows takes a while; a stop or shutdown in that time cancels the merge.
        if (input.recapOnly || input.halted?.() === true) throw new Error('the run stopped before this merge')
        return input.run(command, args)
      },
      queueRepair: async (request) => {
        if (!input.folder || input.state.lane == null || input.halted?.()) return
        await advanceRepair(input, input.folder, String(input.state.lane), repair, plan, group.rows, group.merged, request)
        queued = true
      },
    })
    const repairSignal = result.decision.repairSignal
    if (plan && !queued && input.folder && input.state.lane && !input.halted?.()) {
      await advanceRepair(input, input.folder, String(input.state.lane), repair, plan, group.rows, group.merged)
    }
    mergedNow.push(...result.actions.completed)
    await input.store.journal({
      at: input.now(),
      repo,
      rows: result.decision.rows.map(({ id, action }) => ({ id, action })),
      stopped: result.decision.stoppedRows,
      merged: result.actions.completed,
      refused: result.actions.refused,
      ...(repairSignal === null ? {} : { repairSignal, repairQueued: queued && !input.recapOnly }),
    })
    if (repairSignal !== null) repairSignals.push(repairSignal)
  }
  if (unread.length > 0) await input.store.journal({ at: input.now(), unread })
  return { repos: [...byRepo.keys()], merged: mergedNow, repairSignals }
}
