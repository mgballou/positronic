import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { absPath, EMPTY_RUN_STATE, instant, runId, taskId } from '../../../packages/deciding/src/index.js'
import { readText } from '../../../packages/runtime/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { mapAdoptedRow } from '../../cli/src/adopted-row.js'
import { fileMergeCycleStore, runMergeCycle } from '../src/merge-cycle.js'
import type { HostedPullRequest, MergeCycleInput } from '../src/merge-cycle.js'
import { loadQueueFiles } from '../src/queue-loader.js'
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
    expect(raw.cost_budget).toBe(2)
    expect(repairFor('later', 'o/r', 'main').id).not.toBe(repair.id)
    expect(repairFor('run', 'o/s', 'main').id).not.toBe(repair.id)
    expect(repairFor('run', 'o/r', 'release').id).not.toBe(repair.id)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

async function scenario(folder: string, roots = ['a', 'other'], repairReadError?: Error) {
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
  const merged = new Set<string>()
  const prBases = new Map<string, string>()
  const behind = new Set<string>()
  let latePR: HostedPullRequest | null = pr
  let faults: unknown[] = []
  let abandoned: unknown[] = []
  let repairOutcome: Record<string, unknown> | undefined
  const cycle = () => runMergeCycle({
    folder, store: store(), now: () => 1, merge: { 'o/r': 'on-green' },
    state: { lane: 'night', runId: 'run', queue, started: [...ids, repair.id], sentinels: [
      ...ids.map(task => ({ task })), ...(repairOutcome ? [{ task: repair.id, ...repairOutcome }] : []),
    ], faults, abandoned, stopped: null } as never,
    hosted: {
      repoFor: async () => ({ repo: 'o/r', defaultBranch: 'main' }),
      behindBy: async (_, base, head) => Number(behind.has(head + ':' + base)),
      pullRequest: async (_, branch) => {
        if (branch === repair.branch) {
          if (repairReadError) throw repairReadError
          return { ...pr, check, state: merged.has(branch) ? 'MERGED' : 'OPEN' }
        }
        return branch === 'c' ? latePR : branch === 'b' && !created ? null : { ...pr, headSha: branch, baseBranch: prBases.get(branch) ?? pr.baseBranch, state: merged.has(branch) ? 'MERGED' : 'OPEN' }
      },
    },
    branchOf: async cwd => cwd.slice(folder.length + 1),
    prepareBranch: async row => {
      commands.push(row.branch + '<-' + row.prBase)
      behind.delete(row.branch + ':' + row.prBase)
    },
    run: async (_, args) => {
      commands.push(args.join(' '))
      if (args[1] === 'edit') prBases.set(args[2]!, args[args.indexOf('--base') + 1]!)
      if (args.includes('create')) {
        if (refuse) { refuse = false; throw new Error('offline') }
        created = true
        prBases.set(args[args.indexOf('--head') + 1]!, args[args.indexOf('--base') + 1]!)
      }
    },
  } satisfies MergeCycleInput)
  const late = (base: string | null = 'main') => {
    latePR = base === null ? null : { ...pr, baseBranch: base }
    ids.push('c')
    queue.push({ ...queue[0]!, id: 'c', cwd: join(folder, 'c'), preconditions: [{ kind: 'after', tasks: ['b'] }] })
  }
  return {
    cycle, store, repair, commands, late, merged,
    retarget: (branch: string, base: string, isBehind: boolean) => {
      prBases.set(branch, base)
      if (isBehind) behind.add(branch + ':' + base)
    },
    admit: () => queue.push({ ...queue[0]!, id: repair.id, cwd: join(folder, 'repair') }),
    set: (value: typeof check) => { check = value },
    fault: (fault: unknown) => { faults = [{ fault }] },
    abandon: () => { abandoned = [{ task: repair.id, why: 'stopped' }] },
    finish: (outcome: Record<string, unknown> = {}) => { repairOutcome = outcome },
  }
}

it('resumes a shared repair across restarts, retargets open PRs and retries only unfinished branches', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder)
    await s.cycle()
    expect(await s.store().stopped()).toEqual(['a', 'b', 'other'])
    expect(s.commands).toEqual([])
    s.set('passed')
    s.finish()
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

it('persists a cleaned retry when the repair PR read fails', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const error = new Error('gh pr view failed\nAuthorization: Bearer opaqueFirst\n  opaqueSecond\nCheck repository access.')
    const s = await scenario(folder, ['a'], error)
    await s.cycle()
    expect(await s.store().repairs!()).toMatchObject([{
      retry: 'Could not read repair PR: gh pr view failed\nAuthorization: [redacted]\nCheck repository access.',
    }])
    expect(await s.store().stopped()).toEqual(['a', 'b'])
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
    s.finish()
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
    s.finish()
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

it.each([
  [{ status: 'blocked', outcome: 'Repair blocked' }, 'Repair blocked'],
  [{ checks: [{ name: 'compile', result: 'failed' }] }, 'Repair check failed: compile'],
  [{ unreadable: 'invalid report' }, 'Unreadable repair sentinel: invalid report'],
])('keeps a green repair and its waiting rows stopped when its report is %o', async (outcome, reason) => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder, ['a'])
    s.set('passed')
    await s.cycle()
    s.admit()
    await s.cycle()
    s.finish(outcome)
    await s.cycle()
    expect(s.commands).toEqual([])
    expect(await s.store().repairs!()).toMatchObject([{ reason, completed: [] }])
    expect(await s.store().stopped()).toEqual(['a', 'b'])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it.each([
  ['native blocked sentinel', 'Repair refused'],
  ['native unreadable sentinel', 'Unreadable repair sentinel: invalid report'],
  ['abandoned repair', 'Repair abandoned: stopped'],
])('records failure from a %s even if older state already released the stack', async (kind, reason) => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder, ['a'])
    await s.cycle()
    const [plan] = await s.store().repairs!()
    await s.store().saveRepair!({ ...plan!, completed: ['a', 'b'] })
    s.admit()
    s.merged.add(s.repair.branch)
    s.set('passed')
    await s.cycle()
    expect(s.commands).toEqual([])
    if (kind === 'native blocked sentinel') s.fault({ kind: 'agent-blocked', agent: s.repair.id, dialog: 'Repair refused' })
    else if (kind === 'native unreadable sentinel') s.fault({ kind: 'sentinel-unreadable', task: s.repair.id, detail: 'invalid report' })
    else s.abandon()
    await s.cycle()
    expect(s.commands).toEqual([])
    expect(await s.store().repairs!()).toMatchObject([{ reason }])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it.each([
  ['main', []],
  ['b', ['pr edit c --repo o/r --base main']],
  [null, ['pr create --repo o/r --head c --base main --title c --body Stacked on main']],
] as const)('prepares a late dependent with PR base %s on the surviving base after its predecessor merges', async (base, actions) => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder, ['a'])
    s.set('passed')
    s.finish()
    await s.cycle()
    await s.cycle()
    for (const branch of [s.repair.branch, 'a', 'b']) s.merged.add(branch)
    s.commands.length = 0
    s.late(base)
    await s.cycle()
    expect(s.commands).toEqual(['c<-main', ...actions])
    expect(await s.store().repairs!()).toMatchObject([{ completed: ['a', 'b', 'c'] }])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('retargets already stacked PRs after their predecessors merge and retain their branches', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder, ['a'])
    s.set('passed')
    s.finish()
    await s.cycle()
    await s.cycle()
    s.commands.length = 0
    s.merged.add(s.repair.branch)
    await s.cycle()
    s.merged.add('a')
    await s.cycle()
    expect(s.commands).toEqual([
      'a<-main', 'pr edit a --repo o/r --base main',
      'b<-main', 'pr edit b --repo o/r --base main',
    ])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it.each([true, false])('checks automatically retargeted branches after the repair and parent merge (behind: %s)', async isBehind => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const s = await scenario(folder, ['a'])
    s.set('passed')
    s.finish()
    await s.cycle()
    await s.cycle()
    s.commands.length = 0
    s.merged.add(s.repair.branch)
    s.retarget('a', 'main', isBehind)
    await s.cycle()
    s.merged.add('a')
    s.retarget('b', 'main', isBehind)
    await s.cycle()
    await s.cycle()
    expect(s.commands.filter(command => !command.startsWith('pr merge '))).toEqual(isBehind ? ['a<-main', 'b<-main'] : [])
    expect(await s.store().repairs!()).toMatchObject([{ completed: ['a', 'b'] }])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('admits only the current repair when a previous run exits after loading its repair', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'stack-'))
  try {
    const instance = join(folder, 'instance')
    const task = { cwd: folder, lock: 'shared', minutes: 300000, budget: 2 } as never
    const load = async (run: string) => {
      const log = await FileEventLog.open(absPath(folder), runId(run))
      try {
        return await loadQueueFiles(log, { ...EMPTY_RUN_STATE({} as never), runId: runId(run), phase: 'feed-queue' }, {
          folder: instance, lane: 'night', home: folder, now: instant(1),
        })
      } finally {
        await log.close()
      }
    }
    const original = repairFor('original', 'o/r', 'main')
    const next = repairFor('next', 'o/r', 'main')
    await fileRepair(instance, 'night', original, task)
    expect((await load('original')).state.queue.map(row => row.id)).toEqual([taskId(original.id)])
    await fileRepair(instance, 'night', next, task)
    expect((await load('next')).state.queue.map(row => row.id)).toEqual([taskId(next.id)])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
