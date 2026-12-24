import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { Task } from '../../../packages/deciding/src/index.js'
import { archiveFile, createFile, readText } from '../../../packages/runtime/src/index.js'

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
