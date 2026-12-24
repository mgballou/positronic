import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { readText } from '../../../packages/runtime/src/index.js'
import { mapAdoptedRow } from '../../cli/src/adopted-row.js'
import { fileMergeCycleStore, runMergeCycle } from '../src/merge-cycle.js'
import type { HostedPullRequest, MergeCycleInput } from '../src/merge-cycle.js'
import { fileRepair, repairFor } from '../src/repair-row.js'

it('files one loadable repair per run, repository and base even when callers race', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'repair-'))
  try {
    const repair = repairFor('run', 'o/r', 'main')
    const task = { cwd: folder, lock: 'shared', minutes: 300000, budget: 2 } as never
    await Promise.all([1, 2].map(() => fileRepair(folder, 'night', repair, task)))
    const lane = join(folder, 'queue', 'night')
    expect(await readdir(lane)).toEqual([repair.id + '.json'])
    const [raw] = JSON.parse((await readText(join(lane, repair.id + '.json')))!)
    expect(mapAdoptedRow(raw, { folder: join(folder, 'instance'), home: folder, done: new Set() })).toMatchObject({
      row: { id: repair.id, cwd: folder, workKind: 'code', lock: 'shared', minutes: 5, brief: expect.stringContaining(repair.branch) },
    })
    expect(repairFor('run', 'o/s', 'main').id).not.toBe(repair.id)
    expect(repairFor('run', 'o/r', 'release').id).not.toBe(repair.id)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

async function scenario(folder: string, roots = ['a', 'other']) {
  const repair = repairFor('run', 'o/r', 'main')
  const store = () => fileMergeCycleStore(folder, 'instance', 'run')
  for (const id of roots) await store().recordBaseline!(id, 'failed')
  const ids = ['a', 'b', ...roots.slice(1)]
  const queue = ids.map((id) => ({
    id, cwd: join(folder, id), lock: null, budget: 1, minutes: 300000,
    preconditions: id === 'b' ? [{ kind: 'after', tasks: ['a'] }] : [],
  }))
  const commands: string[] = []
  const pr: HostedPullRequest = { number: 1, state: 'OPEN', check: 'passed', review: 'fresh', baseBranch: 'main', headSha: 'a'.repeat(40) }
  let check: HostedPullRequest['check'] = 'pending'
  let refuse = true
  let created = false
  const cycle = () => runMergeCycle({
    folder, store: store(), now: () => 1, merge: { 'o/r': 'on-green' },
    state: { lane: 'night', runId: 'run', queue, started: ids, sentinels: ids.map(task => ({ task })), stopped: null } as never,
    hosted: {
      repoFor: async () => ({ repo: 'o/r', defaultBranch: 'main' }), behindBy: async () => 0,
      pullRequest: async (_, branch) => branch === repair.branch ? { ...pr, check } : branch === 'b' && !created ? null : pr,
    },
    branchOf: async cwd => cwd.slice(folder.length + 1),
    prepareBranch: async row => { commands.push(row.branch + '<-' + row.prBase) },
    run: async (_, args) => {
      commands.push(args.join(' '))
      if (args.includes('create')) {
        if (refuse) { refuse = false; throw new Error('offline') }
        created = true
      }
    },
  } satisfies MergeCycleInput)
  const late = () => {
    ids.push('c')
    queue.push({ ...queue[0]!, id: 'c', cwd: join(folder, 'c'), preconditions: [{ kind: 'after', tasks: ['b'] }] })
  }
  return { cycle, store, repair, commands, late, set: (value: typeof check) => { check = value } }
}

it('resumes a shared repair across restarts, retargets open PRs and retries only unfinished branches', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder)
    await s.cycle()
    expect(await s.store().stopped()).toEqual(['a', 'b', 'other'])
    expect(s.commands).toEqual([])
    s.set('passed')
    await s.cycle()
    await s.cycle()
    expect(s.commands).toEqual([
      'a<-' + s.repair.branch, 'pr edit a --repo o/r --base ' + s.repair.branch,
      'b<-a', 'pr create --repo o/r --head b --base a --title b --body Stacked on a',
      'b<-a', 'pr create --repo o/r --head b --base a --title b --body Stacked on a',
      'other<-' + s.repair.branch, 'pr edit other --repo o/r --base ' + s.repair.branch,
    ])
    expect(await s.store().stopped()).toEqual([])
    expect(await readdir(join(folder, 'queue', 'night'))).toEqual([s.repair.id + '.json'])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('keeps the stack stopped and records why the repair failed', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder)
    s.set('failed')
    await s.cycle()
    s.set('passed')
    await s.cycle()
    expect(s.commands).toEqual([])
    expect(await s.store().stopped()).toEqual(['a', 'b', 'other'])
    expect(await s.store().repairs!()).toMatchObject([{ reason: 'Repair checks failed', completed: [] }])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('continues after the last failed baseline has resumed and includes a later dependent', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder, ['a'])
    s.set('passed')
    await s.cycle()
    expect(await s.store().stopped()).toEqual(['b'])
    await s.cycle()
    expect(await s.store().stopped()).toEqual([])
    s.late()
    await s.cycle()
    expect(s.commands.slice(-2)).toEqual(['c<-b', 'pr edit c --repo o/r --base b'])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
