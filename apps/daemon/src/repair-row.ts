import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { Task } from '../../../packages/deciding/src/index.js'
import { archiveFile, createFile, readText, resumeAfterRepair } from '../../../packages/runtime/src/index.js'
import type { RechainedRow, RepairQueueRow } from '../../../packages/runtime/src/index.js'
import type { FinishedRow, MergeCycleInput } from './merge-cycle.js'

/** Independent of which finished row GitHub happened to return first. */
export function repairFor(run: string, repo: string, baseBranch: string) {
  const key = createHash('sha256').update(JSON.stringify([run, repo, baseBranch])).digest('hex').slice(0, 20)
  return { id: 'repair-' + key, branch: 'repair/' + key, repo, baseBranch }
}

type Repair = ReturnType<typeof repairFor>

/** The inline brief and queue row become visible together. */
export async function fileRepair(folder: string, lane: string, repair: Repair, task: Task): Promise<void> {
  const directory = join(folder, 'queue', lane)
  const path = join(directory, repair.id + '.json')
  const row = {
    name: repair.id, class: 'code', work_kind: 'code',
    cwd: task.cwd, lock: task.lock, project: task.project, agent: task.agent,
    budget_minutes: Number(task.minutes) / 60000, cost_budget: task.budget,
    brief: [
      'Fix the checks already failing on ' + repair.repo + ' before feature work began.',
      'Use a separate worktree from the latest origin/' + repair.baseBranch + '. Leave the current checkout untouched.',
      'Push ' + repair.branch + ' and open a PR against ' + repair.baseBranch + '.',
      'Run the failing checks and report the PR and evidence in your sentinel. Do not merge.',
    ].join('\n'),
  }
  await mkdir(directory, { recursive: true })
  const text = JSON.stringify([row], null, 2) + '\n'
  if (!await createFile(path, text) && await readText(path) !== text) {
    throw new Error('A different queue row holds ' + repair.id)
  }
}

/** Once admitted, the run log owns this task. A later run must not reload it. */
export async function retireRepair(folder: string, lane: string, repair: Repair): Promise<void> {
  const queue = join(folder, 'queue')
  const path = join(queue, lane, repair.id + '.json')
  if (await readText(path) !== null) await archiveFile(queue, 'archive', path)
}

export type RepairPlan = Repair & {
  source: string
  rechain: RechainedRow[]
  completed: readonly string[]
  reason?: string
  retry?: string
}

const execute = promisify(execFile)

/** Merge remote tips without checking out, resetting or dirtying the agent's worktree. */
async function prepare(input: MergeCycleInput, row: RechainedRow, current: FinishedRow, expected: string) {
  const git = async (...args: string[]) => {
    if (input.halted?.()) throw new Error('Run stopped during branch preparation')
    return (await execute('git', args, { cwd: current.cwd, timeout: 60_000 })).stdout.trim()
  }
  const tip = async (branch: string) => {
    const ref = 'refs/heads/' + branch
    await git('check-ref-format', ref)
    const tracking = 'refs/remotes/origin/' + branch
    await git('fetch', '--no-tags', '--no-write-fetch-head', 'origin', ref + ':' + tracking)
    return git('rev-parse', '--verify', tracking + '^{commit}')
  }
  if (row.branch === current.defaultBranch || row.branch === row.prBase) throw new Error('Unsafe stack branch')
  const head = await tip(row.branch)
  const base = await tip(row.prBase)
  if (base !== expected || (current.pr && current.pr.headSha !== head)) throw new Error('Branch moved during repair')
  if (await git('merge-base', head, base) === base) return head
  const tree = await git('merge-tree', '--write-tree', head, base)
  const merged = await git('commit-tree', tree, '-p', head, '-p', base, '-m', 'Merge ' + row.prBase + ' into ' + row.branch)
  await git('push', 'origin', merged + ':refs/heads/' + row.branch)
  return merged
}

/** A dependent can finish after the original baseline stops have been released. */
export function includeDependents(plan: RepairPlan, rows: FinishedRow[]) {
  for (const { task, branch } of rows) {
    if (plan.rechain.some(row => row.id === task.id)) continue
    const dependencies = task.preconditions?.flatMap(c => c.kind === 'after' ? c.tasks.map(String) : []) ?? []
    const parent = plan.rechain.findLast(row => dependencies.includes(row.id))
    if (parent) plan.rechain.push({ id: String(task.id), branch, after: [parent.id], prBase: parent.branch })
  }
}

function extend(plan: RepairPlan, request: RepairQueueRow) {
  for (const row of request.rechain) {
    if (plan.rechain.some(item => item.id === row.id)) continue
    plan.rechain.push(row.after[0] === request.id
      ? { ...row, prBase: plan.branch, after: [plan.id] }
      : row)
  }
}

function taskFailure(input: MergeCycleInput, id: string): string | undefined {
  const abandoned = input.state.abandoned?.find(entry => entry.task === id)
  if (abandoned && abandoned.why !== 'already-finished') return 'Repair abandoned: ' + abandoned.why
  const sentinel = input.state.sentinels.find(item => item.task === id)
  const failed = sentinel?.checks?.find(check => check.result === 'failed')
  if (failed) return 'Repair check failed: ' + failed.name
  if (sentinel?.unreadable) return 'Unreadable repair sentinel: ' + sentinel.unreadable
  if (sentinel?.status === 'blocked') return sentinel.outcome || 'Repair blocked'
  return undefined
}

export async function advanceRepair(
  input: MergeCycleInput, folder: string, lane: string, repair: Repair, prior: RepairPlan | undefined,
  rows: FinishedRow[], request?: RepairQueueRow,
) {
  const save = input.store.saveRepair
  if (!save) throw new Error('Repair storage unavailable')
  const plan: RepairPlan | undefined = prior ?? (request && {
    ...repair, source: request.id.slice('repair-'.length), rechain: [], completed: [],
  })
  if (!plan) throw new Error('Missing repair plan')
  if (request) extend(plan, request)
  await save(plan)
  const source = rows.find(row => row.task.id === plan.source)
  const admitted = input.state.queue.some(task => task.id === plan.id)
  if (admitted) await retireRepair(folder, lane, repair)
  else if (source) {
    await input.store.recordBranch(plan.id, plan.branch)
    await fileRepair(folder, lane, repair, source.task)
  }
  if (plan.reason || input.halted?.()) return
  const failure = taskFailure(input, plan.id)
  if (failure) {
    plan.reason = failure
    await save(plan)
    return
  }
  const pr = await input.hosted.pullRequest(plan.repo, plan.branch)
  if (pr?.state === 'CLOSED') plan.reason = 'Repair PR closed without merging'
  else if (pr && pr.baseBranch !== plan.baseBranch) plan.reason = 'Repair PR targets the wrong base'
  else if (pr?.check === 'failed') plan.reason = 'Repair checks failed'
  if (plan.reason || !pr || pr.check !== 'passed') {
    await save(plan)
    return
  }
  const heads = new Map<string, string>()
  for (const row of rows) if (row.pr) heads.set(row.branch, row.pr.headSha)
  heads.set(plan.branch, pr.headSha)
  // runRechainActions prepares a row immediately before issuing its create.
  let target: RechainedRow
  const result = await resumeAfterRepair({
    repo: plan.repo, repairCheck: pr.check, rechain: plan.rechain, alreadyCompleted: plan.completed,
    prepareBranch: async row => {
      const current = rows.find(item => item.task.id === row.id && item.branch === row.branch)
      const base = heads.get(row.prBase)
      if (!current || !base || row.branch === plan.branch || input.halted?.()) throw new Error('Stack branch unavailable')
      target = row
      if (input.prepareBranch) await input.prepareBranch(row)
      else heads.set(row.branch, await prepare(input, row, current, base))
    },
    run: async () => {
      if (input.halted?.()) throw new Error('Run stopped before stacking PR')
      const { branch, prBase: base } = target
      const open = rows.find(item => item.branch === branch)?.pr
      // The daemon's cwd need not be a clone, so gh cannot infer a title from local commits.
      if (!open) await input.run('gh', [
        'pr', 'create', '--repo', plan.repo, '--head', branch, '--base', base, '--title', target.id, '--body', 'Stacked on ' + base,
      ])
      else if (open.baseBranch !== base) await input.run('gh', ['pr', 'edit', branch, '--repo', plan.repo, '--base', base])
    },
  })
  if (result.status === 'resumed') {
    plan.completed = result.completed
    if (result.refused) plan.retry = result.refused.reason
    else delete plan.retry
    await save(plan)
  }
}
