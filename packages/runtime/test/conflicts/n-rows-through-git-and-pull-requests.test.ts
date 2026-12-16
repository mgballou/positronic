/**
 * Conflict row N: rows through git and pull requests. A row lists the paths it
 * writes, and the engine holds a row whose paths overlap earlier work until
 * that work lands (proposal 007, row N).
 *
 * Every test here goes in through the daemon's queue and admission: a control
 * file a person writes adds the row, `readInputs` reads it, and `nextDecision`
 * and `dispatch` decide and start it. GitHub is a local bare repository with a
 * controlled `gh` (`local-github.ts`), so a "merge" is `git merge --no-ff`
 * pushed to that bare repo. This is not a hosted merge: no network, no checks
 * service and no branch protection.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { questions, writeConfig } from '../../../../apps/cli/src/install-config.js'
import { boot } from '../../../../apps/daemon/src/main.js'
import { PULL_REQUEST_LIMIT, cachedPullRequests, ghPullRequests } from '../../../../apps/daemon/src/path-gate.js'
import { instant } from '../../../../packages/deciding/src/index.js'
import type { IntegrationAdapter } from '../../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../../packages/locks/src/index.js'
import { QueueRowSchema } from '../../../../packages/records/src/index.js'
import { git, localGithub } from './local-github.js'
import type { LocalGithub } from './local-github.js'

const startsOf = (decision: { commands: readonly { kind: string; task?: unknown }[] }): string[] =>
  decision.commands.filter((command) => command.kind === 'start-task').map((command) => String(command.task)).sort()

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const done of cleanups.splice(0)) await done() })

const originalState = process.env['XDG_STATE_HOME']

/** A daemon session on a scratch instance whose rows work in the bare repo's checkout. */
async function daemon(github: LocalGithub, options: {
  readonly cache?: { now: () => number }
  readonly disk?: { free: bigint }
  readonly poolCaps?: Readonly<Record<string, number>>
  readonly concurrency?: number
} = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-conflict-n-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  // The daemon's row locks read the machine's lock folder from the process environment.
  process.env['XDG_STATE_HOME'] = state
  await mkdir(home)
  await mkdir(folder)
  await mkdir(control, { recursive: true })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)

  const started: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) { started.push(request.name ?? ''); return { runner: `fake:${request.name}` } },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'paths-run'],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
      scheduled: {
        title: 'paths-run', deadline: instant(Date.now() + 86_400_000), concurrency: options.concurrency ?? 4, claimLane: 'night',
        poolCaps: options.poolCaps ?? { claude: 4, codex: 4 },
      },
      taskAdapters: { claude: adapter, codex: adapter },
      sendPrompt: async () => undefined,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      ...(options.disk === undefined ? {} : { measureDisk: async () => options.disk!.free }),
      pullRequests: options.cache === undefined ? ghPullRequests(github.gh) : cachedPullRequests(ghPullRequests(github.gh), 60_000, options.cache.now),
    },
  )
  const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
  const began = await session.log.append({ kind: 'run.started', at: session.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null })
  await session.log.append({ kind: 'phase.entered', at: session.now, origin: { kind: 'schedule' }, causedBy: began.id, phase: 'armed', from: 'idle' })
  const write = (name: string, body: object) => writeFile(join(control, `${name}.json`), JSON.stringify({ ...body, runId: 'paths-run', origin: { kind: 'human', via: 'cli' } }))
  /** The control file a person's queue edit becomes. */
  const add = (id: string, paths?: readonly string[], lock: string | null = null, cwd: string | null = github.work, extra: object = {}) => write(id, {
    kind: 'add',
    task: { id, budget: 1, minutes: 5, lock, ...(cwd === null ? {} : { cwd }), brief: `Work on ${id}.`, ...(paths === undefined ? {} : { paths }), ...extra },
  })
  const edit = write
  /** The row's agent wrote its sentinel: the row is resolved. */
  const finish = (task: string) => session.log.append({ kind: 'sentinel.seen', task, seenAt: instant(Date.now()), outcome: 'done', next: null, at: instant(Date.now()), origin: { kind: 'schedule' }, causedBy: null } as never)
  cleanups.push(async () => {
    if (originalState === undefined) delete process.env['XDG_STATE_HOME']; else process.env['XDG_STATE_HOME'] = originalState
    await session.close(); await rm(scratch, { recursive: true, force: true }); await rm(github.root, { recursive: true, force: true })
  })
  return { session, started, add, edit, finish }
}

const holds = async (session: Awaited<ReturnType<typeof daemon>>['session']) => {
  const state = await session.log.replay(session.state)
  return (state.heldRows ?? []).map((row) => [String(row.task), row.why])
}

/** One tick as the daemon runs it: read the control files, decide, start what is admitted. */
const tick = async (day: Awaited<ReturnType<typeof daemon>>) => {
  await day.session.readInputs()
  const decision = await day.session.nextDecision()
  const before = day.started.length
  await day.session.dispatch(decision)
  return day.started.slice(before).sort()
}

describe('N: a row lists the paths it writes', () => {
  it('N: a row with paths is a valid queue row, and a path that climbs out of the repo is refused', () => {
    const row = { id: 'a', budget: 1, minutes: 5, lock: null, brief: 'b' }
    expect(QueueRowSchema.safeParse({ ...row, paths: ['a/../../b'] }).success).toBe(false)
    expect(QueueRowSchema.safeParse({ ...row, paths: ['src/**'] }).success).toBe(false) // a glob would never match a literal path
    expect(QueueRowSchema.safeParse({ ...row, paths: ['src/a?.ts'] }).success).toBe(false)
    expect(QueueRowSchema.safeParse({ ...row, paths: ['C:\\x'] }).success).toBe(false)
    expect(QueueRowSchema.safeParse({ ...row, paths: ['src/..hidden/x', './src'] }).success).toBe(true)
    expect(QueueRowSchema.safeParse({ ...row, paths: ['src/a', 'docs/x.md'] }).success).toBe(true)
    expect(QueueRowSchema.safeParse({ ...row, paths: ['../elsewhere'] }).success).toBe(false)
    expect(QueueRowSchema.safeParse({ ...row, paths: ['/etc/passwd'] }).success).toBe(false)
    expect(QueueRowSchema.safeParse({ ...row, paths: [] }).success).toBe(false)
  })
})

describe('N: rows with independent paths', () => {
  it('N: rows that write different paths start together', async () => {
    const github = await localGithub()
    await github.open('other-work', ['src/b/y.ts']) // an open pull request on a path none of these rows write
    const day = await daemon(github)
    await day.add('writes-a', ['src/a'])
    await day.add('writes-c', ['src/c/z.ts'])

    expect(await tick(day)).toEqual(['writes-a', 'writes-c'])
    expect(day.started.sort()).toEqual(['writes-a', 'writes-c'])
    expect(await holds(day.session)).toEqual([])
  }, 60_000)
})

describe('N: a row with no paths', () => {
  it('N: is never held, even with an open pull request on every path', async () => {
    const github = await localGithub()
    await github.open('big-change', ['src/a/x.ts', 'src/b/y.ts', 'src/c/z.ts'])
    const day = await daemon(github)
    await day.add('no-paths')
    expect(await tick(day)).toEqual(['no-paths'])
    expect(github.transport.calls).toEqual([]) // no row declared paths, so GitHub was never asked
  }, 60_000)
})

describe('N: overlapping rows in one queue', () => {
  it('N: the first row starts and a later row on an overlapping path waits, while a disjoint row behind it starts', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a/x.ts']) // inside the first row's folder
    await day.add('third', ['src/c'])

    expect(await tick(day)).toEqual(['first', 'third'])
    expect(await holds(day.session)).toEqual([['second', 'paths-overlap: row first writes the same path']])
    // Still held while the first row works.
    expect(await tick(day)).toEqual([])
    expect(day.started.sort()).toEqual(['first', 'third'])
  }, 60_000)

  it('N: dropping the first row lifts the hold and the waiter starts', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a/x.ts'])
    // A one-seat race: the first row never started, so it still goes first.
    await day.session.readInputs()
    expect(startsOf(await day.session.nextDecision())).toEqual(['first'])
    expect(await holds(day.session)).toEqual([['second', 'paths-overlap: row first writes the same path']])

    await day.edit('drop-first', { kind: 'drop', task: 'first', why: 'not needed' })
    expect(await tick(day)).toEqual(['second'])
  }, 60_000)

  it('N: an earlier row that waits on a later overlapping row does not hold it, so neither row is stuck', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('early', ['src/a'], null, github.work, { preconditions: [{ kind: 'after', tasks: ['late'] }] })
    await day.add('late', ['src/a/x.ts'])
    expect(await tick(day)).toEqual(['late']) // `early` waits on `late`, so it cannot go first
    expect(await holds(day.session)).toEqual([])
  }, 60_000)

})

describe('N: waiting rows and the queue order', () => {
  it('N: two overlapping rows whose preconditions clear together do not start in one tick', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('setup', ['docs'])
    await day.add('early', ['src/a'], null, github.work, { preconditions: [{ kind: 'after', tasks: ['setup'] }] })
    await day.add('late', ['src/a/x.ts'], null, github.work, { preconditions: [{ kind: 'after', tasks: ['setup'] }] })
    expect(await tick(day)).toEqual(['setup'])
    await day.finish('setup')
    const starts: string[] = []
    for (let attempt = 0; attempt < 4; attempt += 1) starts.push(...await tick(day)) // the first tick after a sentinel may only change phase
    expect(starts).toEqual(['early']) // the first in queue order goes; `late` is never in the same batch
    expect(await holds(day.session)).toEqual([['late', 'paths-overlap: row early writes the same path']])
    expect(day.started.sort()).toEqual(['early', 'setup'])
  }, 60_000)

  it('N: an earlier row waiting on a file the later row makes does not hold it', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('early', ['src/a'], null, github.work, { preconditions: [{ kind: 'file-exists', glob: join(github.work, 'late-done') }] })
    await day.add('late', ['src/a/x.ts'])
    expect(await tick(day)).toEqual(['late'])
    expect(await holds(day.session)).toEqual([])
  }, 60_000)

  it('N: a waiting row\'s branch name excuses a pull request only in that row\'s own repository', async () => {
    const github = await localGithub()
    await github.open('docs', ['docs/a.md']) // a PR on branch `docs` in the daemon's repository
    const other = await localGithub() // a second repository, where a row named `docs` waits
    const day = await daemon(github)
    await day.add('docs', ['other'], null, other.work, { preconditions: [{ kind: 'after', tasks: ['never-runs'] }] })
    await day.add('mine', ['docs'])
    const starts = await tick(day)
    await rm(other.root, { recursive: true, force: true })
    expect(starts).toEqual([])
    expect(await holds(day.session)).toEqual([['mine', 'paths-overlap: pull request #1 is open on the same path']])
  }, 60_000)

  it('N: a row\'s earlier PR does not hold an earlier-queued row that the later row would then hold in turn', async () => {
    const github = await localGithub()
    await github.open('b-row', ['src/a/x.ts']) // an earlier attempt of the later row
    const day = await daemon(github)
    await day.add('a-row', ['src/a'])
    await day.add('b-row', ['src/a/x.ts'])
    expect(await tick(day)).toEqual(['a-row'])
    expect(await holds(day.session)).toEqual([['b-row', 'paths-overlap: row a-row writes the same path']])
  }, 60_000)

})

describe('N: a row held for disk as well', () => {
  it('N: a row held for disk does not ask GitHub again every tick', async () => {
    const github = await localGithub()
    const now = Date.now() // frozen: the cache window never ends
    const day = await daemon(github, { cache: { now: () => now }, disk: { free: 0n } })
    await day.add('big', ['src/a'], null, github.work, { largeOutput: true })
    for (let attempt = 0; attempt < 6; attempt += 1) expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['big', 'disk-low']])
    expect(github.transport.calls.length).toBeLessThanOrEqual(2)
  }, 60_000)

  it('N: a row held for disk is released from the PR list only after a fresh read, through the production cache', async () => {
    const github = await localGithub()
    let now = Date.now()
    const disk = { free: 0n }
    const day = await daemon(github, { cache: { now: () => now }, disk })
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a/x.ts'], null, github.work, { largeOutput: true })
    await day.add('third', ['src/c']) // its read caches an empty list
    expect(await tick(day)).toEqual(['first', 'third'])
    expect(await holds(day.session)).toEqual([['second', 'disk-low']])
    await github.open('first', ['src/a/x.ts'])
    now += 20_000
    await day.finish('first')
    disk.free = 1n << 60n
    expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['second', 'paths-overlap: pull request #1 is open on the same path']])
  }, 60_000)

})

describe('N: a held row that is dropped or amended', () => {
  it('N: dropping a held row clears its hold', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a/x.ts'])
    await tick(day)
    expect(await holds(day.session)).toHaveLength(1)
    await day.edit('drop-second', { kind: 'drop', task: 'second', why: 'not needed' })
    await tick(day)
    expect(await holds(day.session)).toEqual([])
    expect((await day.session.log.events()).filter((event) => event.kind === 'task.unheld')).toHaveLength(1)
  }, 60_000)

  it('N: amending the waiter to a disjoint path releases it', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a/x.ts'])
    await tick(day)
    expect(await holds(day.session)).toHaveLength(1)

    await day.edit('move-second', { kind: 'amend', task: 'second', patch: { paths: ['src/b'] } })
    expect(await tick(day)).toEqual(['second'])
  }, 60_000)
})

describe('N: a pull request that is open', () => {
  it('N: a row on a path an open pull request changes waits for the merge, and a merged result releases it', async () => {
    const github = await localGithub()
    await github.open('first-row', ['src/a/x.ts'])
    const day = await daemon(github)
    await day.add('waiter', ['src/a'])

    for (let attempt = 0; attempt < 3; attempt += 1) expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['waiter', 'paths-overlap: pull request #1 is open on the same path']])
    expect(day.started).toEqual([])
    // The query ran in the row's own directory.
    expect(github.transport.calls.every((call) => call.endsWith(`@ ${github.work}`))).toBe(true)

    await github.merge('first-row')
    expect(await tick(day)).toEqual(['waiter'])
    expect(day.started).toEqual(['waiter'])
    expect((await day.session.log.events()).filter((event) => event.kind === 'task.unheld')).toHaveLength(1)
  }, 60_000)

  it('N: failed checks and a stale base never release the hold', async () => {
    const github = await localGithub()
    await github.open('first-row', ['src/a/x.ts'])
    const day = await daemon(github)
    await day.add('waiter', ['src/a'])
    expect(await tick(day)).toEqual([])

    github.checks.set('first-row', 'failed')
    expect(await tick(day)).toEqual([])
    await github.moveMain('docs/unrelated.md') // main moves on: the pull request's base is stale
    expect(await tick(day)).toEqual([])
    github.checks.set('first-row', 'passed')
    expect(await tick(day)).toEqual([]) // green but not merged is still not landed
    expect(await holds(day.session)).toEqual([['waiter', 'paths-overlap: pull request #1 is open on the same path']])
    expect(day.started).toEqual([])

    await github.merge('first-row')
    expect(await tick(day)).toEqual(['waiter'])
  }, 60_000)

  it('N: an unreachable GitHub holds the row instead of guessing, and the row starts once GitHub answers clear', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('waiter', ['src/a'])
    github.transport.down = true
    expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['waiter', 'paths-unreadable: could not list open pull requests (gh pr list failed (http-502))']])

    github.transport.down = false
    expect(await tick(day)).toEqual(['waiter'])
  }, 60_000)

  it('N: a pull request on a disjoint path does not hold the row', async () => {
    const github = await localGithub()
    await github.open('first-row', ['src/b/y.ts'])
    const day = await daemon(github)
    await day.add('waiter', ['src/a', 'src/c'])
    expect(await tick(day)).toEqual(['waiter'])
  }, 60_000)

  it('N: the row\'s own branch is not a rival to the row', async () => {
    const github = await localGithub()
    await github.open('retry-row', ['src/a/x.ts']) // an earlier attempt of the same row opened this
    const day = await daemon(github)
    await day.add('retry-row', ['src/a'])
    expect(await tick(day)).toEqual(['retry-row'])
  }, 60_000)

  it('N: a pull request closed without a merge stops holding, since nothing from it will land', async () => {
    const github = await localGithub()
    await github.open('first-row', ['src/a/x.ts'])
    const day = await daemon(github)
    await day.add('waiter', ['src/a'])
    expect(await tick(day)).toEqual([])
    github.close('first-row')
    expect(await tick(day)).toEqual(['waiter'])
  }, 60_000)
})

describe('N: a row that hands over to its pull request', () => {
  it('N: the waiter stays held after the first row finishes and opens its PR, even through the daemon\'s PR cache, and starts after the merge', async () => {
    const github = await localGithub()
    let now = Date.now()
    const day = await daemon(github, { cache: { now: () => now } })
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a/x.ts'])
    await day.add('third', ['src/c']) // an unrelated row: its start reads and caches the (empty) PR list
    expect(await tick(day)).toEqual(['first', 'third'])
    expect(await holds(day.session)).toEqual([['second', 'paths-overlap: row first writes the same path']])

    // The first row opens its PR and finishes inside the cache window.
    await github.open('first', ['src/a/x.ts'])
    now += 20_000
    await day.finish('first')
    expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['second', 'paths-overlap: pull request #1 is open on the same path']])

    await github.merge('first')
    now += 61_000 // a cached list that still shows the PR may hold the row a little longer, never release it early
    expect(await tick(day)).toEqual(['second'])
  }, 60_000)
})

describe('N: how rows name their repository and how paths change', () => {
  it('N: two rows in one directory overlap whether or not they name a lock', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('first', ['src/a'], 'work') // the lock names the directory
    await day.add('second', ['src/a/x.ts'], null)
    expect(await tick(day)).toEqual(['first'])
    expect(await holds(day.session)).toEqual([['second', 'paths-overlap: row first writes the same path']])
  }, 60_000)

  it('N: a row in a linked worktree and a row in the checkout are one repository', async () => {
    const github = await localGithub()
    const worktree = join(github.root, 'linked')
    await git(github.work, 'worktree', 'add', '-b', 'linked-branch', worktree, 'main')
    const day = await daemon(github)
    await day.add('first', ['src/a'])
    await day.add('second', ['src/a'], null, worktree)
    await day.add('third', ['src/a/x.ts'], null, join(github.work, 'src')) // a subfolder of the same checkout
    expect(await tick(day)).toEqual(['first'])
    expect(await holds(day.session)).toEqual([
      ['second', 'paths-overlap: row first writes the same path'],
      ['third', 'paths-overlap: row first writes the same path'],
    ])
  }, 60_000)

  it('N: a running row blocks an overlapping row that sits earlier in the queue and is amended onto its path', async () => {
    const github = await localGithub()
    await github.open('theirs', ['src/b/y.ts']) // holds the early row for its first path
    const day = await daemon(github)
    await day.add('early', ['src/b'])
    await day.add('late', ['src/a'])
    expect(await tick(day)).toEqual(['late'])
    await day.edit('move-early', { kind: 'amend', task: 'early', patch: { paths: ['src/a'] } })
    expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['early', 'paths-overlap: row late writes the same path']])
  }, 60_000)

  it('N: a row that lists paths but names no cwd is held with that reason, not left to fail on the instance folder', async () => {
    const github = await localGithub()
    const day = await daemon(github)
    await day.add('lost', ['src/a'], null, null)
    expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['lost', 'paths-no-directory: the row lists paths but names no cwd']])
    expect(github.transport.calls).toEqual([])
  }, 60_000)

  it('N: a row that is also held for disk keeps that hold, logs one hold, and takes the path hold when the disk lifts', async () => {
    const github = await localGithub()
    await github.open('first-row', ['src/a/x.ts'])
    const disk = { free: 0n }
    const day = await daemon(github, { disk })
    await day.add('both', ['src/a'], null, github.work, { largeOutput: true })
    for (let attempt = 0; attempt < 3; attempt += 1) expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['both', 'disk-low']])
    expect((await day.session.log.events()).filter((event) => event.kind === 'task.held')).toHaveLength(1)

    disk.free = 1n << 60n
    expect(await tick(day)).toEqual([])
    expect(await holds(day.session)).toEqual([['both', 'paths-overlap: pull request #1 is open on the same path']])
    await github.merge('first-row')
    expect(await tick(day)).toEqual(['both'])
  }, 60_000)

  it('N: clearing paths on a held row releases it', async () => {
    const github = await localGithub()
    await github.open('first-row', ['src/a/x.ts'])
    const day = await daemon(github)
    await day.add('waiter', ['src/a'])
    expect(await tick(day)).toEqual([])
    await day.edit('clear', { kind: 'amend', task: 'waiter', patch: { paths: null } })
    expect(await tick(day)).toEqual(['waiter'])
  }, 60_000)
})

describe('N: how often the daemon asks GitHub', () => {
  it('N: a row that waits for a seat, not for a hold, costs one read a cache window however many ticks it waits', async () => {
    const github = await localGithub()
    const now = Date.now()
    const day = await daemon(github, { cache: { now: () => now }, concurrency: 2 })
    await day.add('first', ['src/a'])
    await day.add('second', ['src/b'])
    await day.add('third', ['src/c']) // the lane has two seats: this row waits for one
    expect(await tick(day)).toEqual(['first', 'second'])
    for (let attempt = 0; attempt < 4; attempt += 1) expect(await tick(day)).toEqual([])
    expect(github.transport.calls).toHaveLength(1)
  }, 60_000)

  it('N: a pull request that fills GitHub\'s 100-file page stands for the whole repository', async () => {
    const files = Array.from({ length: 100 }, (_, index) => ({ path: `big/f${index}.ts` }))
    const lister = ghPullRequests(async () => JSON.stringify([{ number: 9, headRefName: 'big', files }]))
    expect(await lister('/repo')).toEqual([{ number: 9, branch: 'big', files: ['.'] }])
    const small = ghPullRequests(async () => JSON.stringify([{ number: 9, headRefName: 'small', files: files.slice(0, 99) }]))
    expect((await small('/repo'))[0]?.files).toHaveLength(99)
  })

  it('N: a repository with no GitHub remote has nothing open, while any other gh failure holds', async () => {
    const noRemote = ghPullRequests(async () => { throw new Error('no git remotes found') })
    expect(await noRemote('/repo')).toEqual([])
    // gh says this for a GitHub Enterprise host it is not logged in to as well, so it holds with the unknown-host class.
    const unknownHost = ghPullRequests(async () => { throw new Error('none of the git remotes configured for this repository point to a known GitHub host') })
    await expect(unknownHost('/repo')).rejects.toThrow('gh pr list failed (unknown-host)')
    const noGit = ghPullRequests(async () => { throw Object.assign(new Error('Command failed'), { stderr: 'fatal: not a git repository' }) })
    expect(await noGit('/repo')).toEqual([])
    const down = ghPullRequests(async () => { throw new Error('gh: HTTP 502') })
    await expect(down('/repo')).rejects.toThrow('gh pr list failed (http-502)')
  })

  it('N: a list that fills the limit holds rows rather than risk a rival it did not show', async () => {
    const full = JSON.stringify(Array.from({ length: PULL_REQUEST_LIMIT }, (_, index) => ({ number: index + 1, headRefName: `b${index}`, files: [] })))
    await expect(ghPullRequests(async () => full)('/repo')).rejects.toThrow('fill the list limit')
  })
})

describe('N: the daemon asks GitHub no faster than its cache allows', () => {
  it('N: one read serves every tick inside the window, and a failed read is remembered for the window too', async () => {
    let now = 1_000
    let calls = 0
    let fail = false
    const list = cachedPullRequests(async () => { calls += 1; if (fail) throw new Error('down'); return [] }, 60_000, () => now)
    await list('/repo'); await list('/repo'); await list('/other')
    expect(calls).toBe(2)
    await list('/repo', { fresh: true }) // a row about to start asks again whatever the window says
    expect(calls).toBe(3)
    now += 60_000
    fail = true
    await expect(list('/repo')).rejects.toThrow('down')
    await expect(list('/repo')).rejects.toThrow('down')
    expect(calls).toBe(4)
  })
})
