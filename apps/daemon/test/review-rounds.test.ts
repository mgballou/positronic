/**
 * A PR whose reviewer always asks for changes gets three rounds, a fix and one
 * review of it each, and then stops: its branch is pushed, its lock is free,
 * and one row is left for a later run.
 *
 * The daemon is real (`boot`), driven tick by tick as `bin.ts` polls it, with a
 * scratch HOME and state folder, a stub `herdr`, a scratch Git remote, and a clock
 * the test moves. The test writes each row's sentinel in place of its agent.
 */
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { machineLocks } from '../../../packages/locks/src/index.js'
import { absPath, dollars, instant, lockId, mins, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import type { Event, RunState, Task } from '../../../packages/deciding/src/index.js'
import { SentinelSchema } from '../../../packages/records/src/index.js'
import type { ReviewRounds } from '../../../packages/records/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { fileReviewOnce, reviewNamesFor } from '../src/review-once.js'
import { MAX_ROUNDS, minutesRun, reviewsBeforeSeen, roundsPath, stoppedRoundLines } from '../src/review-rounds.js'

const PR = 'https://github.com/example-org/positronic/pull/317'
const AUTHOR = 'claude-sonnet-5-5'
const START = 1_800_000_000_000
const MINUTE = 60_000

const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

const fakeGit = String.raw`#!/usr/bin/env node
const { execFileSync, spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const remote = process.env.FAKE_GIT_REMOTE
const git = process.env.REAL_GIT
const url = 'https://github.com/example-org/positronic.git'
if (args.join(' ') === 'remote get-url --push --all origin') {
  console.log(process.env.FAKE_PUSH_URL || url)
} else {
  if (args[0] === 'push' && args.includes(url) && process.env.FAKE_DELETE_BEFORE_PUSH) {
    execFileSync(git, ['--git-dir', remote, 'update-ref', '-d', 'refs/heads/topic'])
    if (process.env.FAKE_GIT_DIAGNOSTIC) console.error(process.env.FAKE_GIT_DIAGNOSTIC)
  }
  const result = spawnSync(git, args.map(arg => arg === url ? remote : arg), { stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
`

const fakeGh = String.raw`#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const url = 'https://github.com/example-org/positronic/pull/317'
if (process.argv[2] !== 'pr' || process.argv[3] !== 'view' || process.argv[4] !== url) process.exit(1)
const state = process.env.FAKE_PR_STATE || 'OPEN'
if (state === 'unavailable') process.exit(1)
const headRefOid = execFileSync(process.env.REAL_GIT, ['--git-dir', process.env.FAKE_GIT_REMOTE, 'rev-parse', 'refs/pull/317/head'], { encoding: 'utf8' }).trim()
console.log(JSON.stringify({ url, state, headRefName: 'topic', headRefOid, isCrossRepository: process.env.FAKE_PR_FORK === 'yes' }))
`

const fakeHerdr = String.raw`#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const raw = process.argv.slice(2)
const args = raw[0] === '--session' ? raw.slice(2) : raw
const file = process.env.FAKE_HERDR_STATE
const panes = JSON.parse(readFileSync(file, 'utf8'))
const save = (next) => writeFileSync(file, JSON.stringify(next))
appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + '\n')
const [area, action, target] = args
const taskName = (pane) => pane.slice(5).replace(/^restored-/, '')
const agentIdentity = (pane) => process.env.FAKE_HERDR_AGENT_SESSION
  ? { agent_session: { source: 'claude', kind: 'session', value: 'session-' + taskName(pane) } }
  : {}
const paneIdentity = (pane_id) => process.env.FAKE_HERDR_TERMINALS
  ? { terminal_id: 't-' + pane_id, workspace_id: 'ws-' + pane_id.slice(5) }
  : {}
if (action === 'close' && process.env.FAKE_HERDR_CLOSE === 'refuse') process.exit(1)
if (action === 'close' && process.env.FAKE_HERDR_CLOSE === 'ignore') process.exit(0)
const out = (result) => process.stdout.write(JSON.stringify({ result }))
if (area === 'workspace' && action === 'create') {
  const label = args[args.indexOf('--label') + 1]
  save([...new Set([...panes, 'pane-' + label])])
  out({ workspace: { workspace_id: 'ws-' + label }, root_pane: { pane_id: 'pane-' + label } })
} else if (area === 'workspace' && action === 'close') {
  save(panes.filter((pane) => pane !== 'pane-' + target.replace(/^ws-/, '')))
  out({})
} else if (area === 'pane' && action === 'close') { save(panes.filter((pane) => pane !== target)); out({}) }
else if (area === 'agent' && action === 'list') out({ agents: panes.filter(pane => !(process.env.FAKE_HERDR_UNNAMED_RESTORE && pane.startsWith('pane-restored-'))).map((pane_id) => ({ name: process.env.FAKE_HERDR_RESTORE_WITHOUT_NAME && pane_id.startsWith('pane-restored-') ? undefined : taskName(pane_id), pane_id, workspace_id: 'ws-' + pane_id.slice(5), ...paneIdentity(pane_id), ...agentIdentity(pane_id) })) })
else if (area === 'workspace' && action === 'list') out({ workspaces: panes.map((pane_id) => ({ workspace_id: 'ws-' + pane_id.slice(5), label: process.env.FAKE_PERSONAL_WORKSPACE && pane_id.startsWith('pane-restored-') ? 'personal' : taskName(pane_id) })) })
else if (area === 'pane' && action === 'list') out({ panes: panes.map((pane_id) => ({ pane_id, ...paneIdentity(pane_id) })) })
else if (area === 'pane' && action === 'read') out({ text: 'Working on it' })
else if (area === 'agent' && action === 'get') out({ agent: { name: target, agent_status: 'working' } })
else out({})
`

let scratch = ''
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'positronic-review-rounds-')) })
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(scratch, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(realGit, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' }).trim()

/** A checkout on `topic`, whose one published commit is the head of PR 317. */
async function checkout(): Promise<{ readonly cwd: string; readonly remote: string }> {
  const remote = join(scratch, 'remote.git')
  const cwd = join(scratch, 'work', 'positronic')
  await mkdir(cwd, { recursive: true })
  git(scratch, 'init', '-q', '--bare', remote)
  git(cwd, 'init', '-q', '-b', 'topic')
  git(cwd, 'remote', 'add', 'origin', remote)
  await commit(cwd, 'first')
  git(cwd, 'push', '-q', '-u', 'origin', 'topic')
  git(remote, 'update-ref', 'refs/pull/317/head', git(cwd, 'rev-parse', 'HEAD'))
  return { cwd, remote }
}

async function commit(cwd: string, name: string): Promise<void> {
  await writeFile(join(cwd, `${name}.txt`), `${name}\n`)
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', name)
}

async function instance(minutes = 120, limits: { readonly share?: Record<string, number>; readonly selfWorkCapPct?: number } = {}) {
  const state = join(scratch, 'state')
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const bin = join(scratch, 'bin')
  const own = join(state, 'positronic', 'nova')
  await Promise.all([join(own, 'control'), join(own, 'sentinels'), home, folder, bin].map((dir) => mkdir(dir, { recursive: true })))
  for (const [command, script] of [['herdr', fakeHerdr], ['git', fakeGit], ['gh', fakeGh], ['systemctl', '#!/bin/sh\nexit 1\n']] as const) {
    await writeFile(join(bin, command), script, { mode: 0o755 })
  }
  const { cwd, remote } = await checkout()
  vi.stubEnv('REAL_GIT', realGit)
  vi.stubEnv('FAKE_GIT_REMOTE', remote)
  await writeFile(join(scratch, 'panes.json'), '[]')
  await writeFile(join(scratch, 'calls.jsonl'), '')
  vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`)
  vi.stubEnv('HOME', home)
  vi.stubEnv('XDG_STATE_HOME', state)
  vi.stubEnv('FAKE_HERDR_STATE', join(scratch, 'panes.json'))
  vi.stubEnv('FAKE_HERDR_LOG', join(scratch, 'calls.jsonl'))
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '00:00', until: '23:59', on: true, concurrency: 2, ...limits })
  config.reviewTiers = { models: [AUTHOR, 'claude-opus-5-5'], suggestion: 'test order; not a measurement' }
  await writeConfig(config)
  let now = START
  const add = (run: string, id: string, extra: object = {}) => writeFile(join(own, 'control', `add-${run}-${id}.json`), JSON.stringify({
    kind: 'add', runId: run, origin: { kind: 'human', via: 'cli' },
    task: { id, budget: 1, minutes, lock: 'shared-repo', cwd, brief: `Work on ${id}.`, agent: { kind: 'claude', model: AUTHOR }, ...extra },
  }))
  const open = (run: string): Promise<DaemonSession> => boot(['--config', folder, '--lane', 'night', '--run', run],
    { ...process.env, HOME: home, XDG_STATE_HOME: state },
    { locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }), now: () => now })
  const tick = async (session: DaemonSession): Promise<void> => {
    await session.readInputs()
    await session.observeTasks()
    await session.dispatch(await session.nextDecision())
  }
  const finish = async (task: string, extra: object): Promise<void> => {
    const path = join(own, 'sentinels', `${task}.json`)
    await writeFile(path, JSON.stringify({
      task, finished_at: new Date(now).toISOString(), elapsed_minutes: 1, status: 'done', outcome: `${task} finished.`, next: null, produced: [],
      checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read it.' }], ...extra,
    }))
    await utimes(path, new Date(now + 1000), new Date(now + 1000))
  }
  const lockPath = join(state, 'positronic', 'machine', 'locks', 'resources', 'row-shared-repo.json')
  return {
    folder, own, cwd, remote, add, open, tick, finish,
    pass: (ms: number) => { now += ms },
    laneFiles: () => readdir(join(folder, 'queue', 'night')),
    panes: async () => JSON.parse(await readFile(join(scratch, 'panes.json'), 'utf8')) as string[],
    record: async () => JSON.parse(await readFile(roundsPath(folder, PR), 'utf8')) as ReviewRounds,
    lockHeld: () => readFile(lockPath, 'utf8').then(() => true, () => false),
    markLockHolderDead: async () => {
      // Both sessions run in this test process. Model the old daemon's PID
      // having exited so the resumed session takes the existing row lock back.
      const record = JSON.parse(await readFile(lockPath, 'utf8')) as object
      await writeFile(lockPath, JSON.stringify({ ...record, pid: 2_147_483_647 }))
    },
  }
}

type Fixture = Awaited<ReturnType<typeof instance>>

const running = (session: DaemonSession): string[] => session.state.running.map((row) => String(row.task.id))
const started = async (session: DaemonSession): Promise<string[]> =>
  (await session.log.events()).flatMap((event) => event.kind === 'task.started' ? [String(event.task)] : [])

/** Tick on, ending each running row after `minutes` as its agent would, until nothing runs. A reviewer always asks for changes. */
async function drive(fx: Fixture, session: DaemonSession, minutes = 5, until: (task: string) => boolean = () => false): Promise<void> {
  for (let step = 0, idle = 0; step < 60 && idle < 3; step += 1) {
    await fx.tick(session)
    const rows = running(session)
    if (rows.some(until)) return
    idle = rows.length === 0 ? idle + 1 : 0
    fx.pass(minutes * MINUTE)
    for (const row of rows) {
      const review = row.startsWith('review-')
      await fx.finish(row, review ? { verdict: 'changes', outcome: `${row} wants the parser fixed.` } : row.startsWith('other-') ? {} : { pr: PR })
    }
  }
}

const LOOP = [
  'code-row', 'review-positronic-317',
  'fix-positronic-317-r1', 'review-positronic-317-r1',
  'fix-positronic-317-r2', 'review-positronic-317-r2',
  'fix-positronic-317-r3', 'review-positronic-317-r3',
]

describe('a PR that never satisfies its reviewer', () => {
  it('costs three rounds, frees the lock for the row behind it, and leaves one row for a later run', async () => {
    const fx = await instance()
    await fx.add('run-a', 'code-row', { class: 'code' })
    await fx.add('run-a', 'other-row', { class: 'research' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session)

      const order = await started(session)
      expect(order.filter((task) => task !== 'other-row')).toEqual(LOOP)
      expect(MAX_ROUNDS).toBe(3)
      // The row behind it took the lock between two of the PR's rows, not after them all.
      expect(order.indexOf('other-row')).toBeLessThan(order.indexOf('fix-positronic-317-r1'))
      expect(await fx.lockHeld()).toBe(false)
      expect(session.state.locks).toEqual([])
      expect(await fx.laneFiles()).toEqual(['open-positronic-317.json'])
      expect((await session.log.events()).filter((event) => event.kind === 'fault.raised')).toEqual([])

      const brief = await readFile(join(fx.folder, 'queue', 'briefs', 'open-positronic-317.md'), 'utf8')
      expect(brief).toContain('review-positronic-317-r3 wants the parser fixed.')
      expect(brief).toContain('still asks for changes after 3 rounds')
      expect((await fx.record()).stops).toMatchObject([{ run: 'run-a', why: 'rounds', left: 'open-positronic-317' }])

      await writeFile(join(fx.own, 'control', 'stop.json'), JSON.stringify({ kind: 'control', verb: 'stop', runId: 'run-a', origin: { kind: 'human', via: 'cli' } }))
      const recap = join(fx.own, 'recaps', 'run-a.json')
      for (let step = 0; step < 8 && await readFile(recap).catch(() => null) === null; step += 1) { fx.pass(MINUTE); await fx.tick(session) }
      const { carried } = JSON.parse(await readFile(recap, 'utf8')) as { carried: { what: string }[] }
      expect(carried).toHaveLength(1)
      expect(carried[0]!.what).toContain(PR)
    } finally {
      await session.close()
    }
  }, 120_000)

  it('starts the row it left in the next run, reviews that once, and files nothing more', async () => {
    const fx = await instance()
    await fx.add('run-a', 'code-row', { class: 'code' })
    const first = await fx.open('run-a')
    try { await drive(fx, first) } finally { await first.close() }
    const second = await fx.open('run-b')
    try {
      await drive(fx, second)
      expect(await started(second)).toEqual(['open-positronic-317', 'review-positronic-317-r4'])
      expect(await fx.laneFiles()).toEqual([])
      expect((await fx.record()).stops.map((stop) => [stop.run, stop.left])).toEqual([['run-a', 'open-positronic-317'], ['run-b', null]])
      expect((await stoppedRoundLines(fx.folder, 'run-b')).map((line) => line.what)).toEqual([expect.stringContaining('No further row was filed.')])
    } finally {
      await second.close()
    }
  }, 120_000)
})

const refused = async (session: DaemonSession): Promise<string[]> =>
  (await session.log.events()).flatMap((event) => event.kind === 'queue.rowRefused' ? [event.why.replace(/^.*#\d+: /, '')] : [])

describe('the lane limits on the rows of a PR', () => {
  it.each([50, 80])('files every review and fix of a project held to a share of %i percent', async (share) => {
    const fx = await instance(120, { share: { site: share } })
    await fx.add('run-a', 'code-row', { class: 'code', project: 'site' })
    await fx.add('run-a', 'other-row', { class: 'research', project: 'docs' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session)
      expect(await refused(session)).toEqual([])
      expect((await started(session)).filter((task) => task !== 'other-row')).toEqual(LOOP)
    } finally {
      await session.close()
    }
  }, 120_000)

  it('counts a fix of self-work against the self-work cap', async () => {
    const fx = await instance(120, { selfWorkCapPct: 34 })
    await fx.add('run-a', 'code-row', { class: 'code', selfWork: true })
    await fx.add('run-a', 'other-a', { class: 'research' })
    await fx.add('run-a', 'other-b', { class: 'research' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session)
      // One self-work row of five fits 34%; the fix would be a second of five.
      expect(await refused(session)).toEqual(['self-work exceeds the 34% row cap'])
      expect((await started(session)).filter((task) => !task.startsWith('other-'))).toEqual(LOOP.slice(0, 2))
    } finally {
      await session.close()
    }
  }, 120_000)
})

describe('the time of the row that opened the PR', () => {
  it('is shared by its rounds, which stop once it is spent', async () => {
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    const session = await fx.open('run-a')
    try {
      // 11 minutes each: the author, its review, a fix and that fix's review spend the 40.
      await drive(fx, session, 11)
      expect(await started(session)).toEqual(LOOP.slice(0, 4))
      expect((await fx.record()).stops).toMatchObject([{ why: 'time', left: 'open-positronic-317' }])
      expect(await fx.lockHeld()).toBe(false)
    } finally {
      await session.close()
    }
  }, 120_000)

  it('stops a fix that is still busy when it runs out, pushes its commits and frees the lock', async () => {
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    await fx.add('run-a', 'other-row', { class: 'research' })
    const session = await fx.open('run-a')
    const fix = 'fix-positronic-317-r1'
    try {
      await drive(fx, session, 5, (task) => task === fix)
      expect(running(session)).toEqual([fix])
      await commit(fx.cwd, 'fixed')
      await writeFile(join(fx.cwd, 'half.txt'), 'not done\n')

      fx.pass(29 * MINUTE)
      await fx.tick(session)
      expect(running(session)).toEqual([fix])
      expect(await fx.lockHeld()).toBe(true)

      fx.pass(2 * MINUTE)
      await fx.tick(session)
      expect(running(session)).toEqual([])
      expect(await fx.lockHeld()).toBe(false)
      expect(await fx.panes()).not.toContain(`pane-${fix}`)
      expect(git(fx.remote, 'rev-parse', 'topic')).toBe(git(fx.cwd, 'rev-parse', 'HEAD'))
      expect(await fx.laneFiles()).toEqual(['open-positronic-317.json'])
      const brief = await readFile(join(fx.folder, 'queue', 'briefs', 'open-positronic-317.md'), 'utf8')
      expect(brief).toContain('Pushed branch topic.')
      expect(brief).toContain('half.txt')
      expect((await session.log.events()).filter((event) => event.kind === 'task.abandoned')).toMatchObject([{ task: fix, why: 'budget-exceeded' }])

      // A sentinel the stopped agent wrote late files no review.
      await fx.finish(fix, { pr: PR })
      await fx.tick(session)
      expect(await fx.laneFiles()).toEqual(['open-positronic-317.json'])
    } finally {
      await session.close()
    }
  }, 120_000)

})

describe('an expired round after daemon restart', () => {
  it.each([
    ['fix-positronic-317-r1', 'tick'],
    ['review-positronic-317-r1', 'tick'],
    ['fix-positronic-317-r1', 'abandon'],
    ['review-positronic-317-r1', 'abandon'],
  ])('stops the expired %s after restart via %s', async (task, path) => {
    vi.stubEnv('FAKE_HERDR_TERMINALS', 'yes')
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    const first = await fx.open('run-a')
    try {
      await drive(fx, first, 5, (row) => row === task)
      expect(running(first)).toEqual([task])
      await commit(fx.cwd, 'fixed')
    } finally {
      await first.close()
    }

    await fx.markLockHolderDead()
    fx.pass(40 * MINUTE)
    const resumed = await fx.open('run-a')
    try {
      const stop = async () => {
        if (path === 'tick') await fx.tick(resumed)
        else await resumed.dispatch({
          phase: resumed.state.phase,
          commands: [{ kind: 'abandon', task: taskId(task), why: 'quiet-after-nudge' }],
          events: [],
        })
      }

      const published = git(fx.remote, 'rev-parse', 'topic')
      vi.stubEnv('FAKE_HERDR_CLOSE', 'ignore')
      await stop()
      expect(await fx.panes()).toContain(`pane-${task}`)
      expect(await fx.lockHeld()).toBe(true)
      expect(git(fx.remote, 'rev-parse', 'topic')).toBe(published)

      vi.stubEnv('FAKE_HERDR_CLOSE', '')
      await stop()
      expect(await fx.panes()).not.toContain(`pane-${task}`)
      expect(await fx.lockHeld()).toBe(false)
      expect(git(fx.remote, 'rev-parse', 'topic')).toBe(git(fx.cwd, 'rev-parse', 'HEAD'))
      expect((await resumed.log.events()).filter((event) => event.kind === 'task.abandoned'))
        .toMatchObject([{ task, why: 'budget-exceeded' }])
    } finally {
      await resumed.close()
    }
  }, 120_000)
})

describe('an expired round with an unconfirmed close', () => {
  it.each([
    ['fix-positronic-317-r1', 'refuse'],
    ['review-positronic-317-r1', 'ignore'],
  ])('keeps the lock when the expired %s is still alive after close (%s)', async (task, close) => {
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session, 5, (row) => row === task)
      const published = git(fx.remote, 'rev-parse', 'topic')
      await commit(fx.cwd, 'fixed')
      vi.stubEnv('FAKE_HERDR_CLOSE', close)
      fx.pass(40 * MINUTE)
      await fx.tick(session)
      expect(await fx.panes()).toContain(`pane-${task}`)
      expect(await fx.lockHeld()).toBe(true)
      expect(running(session)).toEqual([task])
      expect(git(fx.remote, 'rev-parse', 'topic')).toBe(published)
      expect((await fx.record()).stops).toEqual([])

      await session.dispatch({
        phase: session.state.phase,
        commands: [{ kind: 'abandon', task: taskId(task), why: 'quiet-after-nudge' }],
        events: [],
      })
      expect(await fx.lockHeld()).toBe(true)
      expect(running(session)).toEqual([task])
      const faults = async () => (await session.log.events()).filter(event =>
        event.kind === 'daemon.fault_observed' && event.operation === 'stop expired review round' && event.task === task)
      expect(await faults()).toHaveLength(1)

      vi.stubEnv('FAKE_HERDR_CLOSE', '')
      await fx.tick(session)
      expect(await fx.panes()).not.toContain(`pane-${task}`)
      expect(await fx.lockHeld()).toBe(false)
      expect(git(fx.remote, 'rev-parse', 'topic')).toBe(git(fx.cwd, 'rev-parse', 'HEAD'))
      expect((await session.log.events()).filter(event => event.kind === 'daemon.fault_recovered'))
        .toMatchObject([{ task, operation: 'stop expired review round' }])
    } finally {
      await session.close()
    }
  }, 120_000)

})

it.each([true, false])('keeps the lock until a restored pane is gone (session observed before restore: %s)', async (learned) => {
  vi.stubEnv('FAKE_HERDR_TERMINALS', 'yes')
  const fx = await instance(40)
  await fx.add('run-a', 'code-row', { class: 'code' })
  let session = await fx.open('run-a')
  const task = 'fix-positronic-317-r1'
  const restored = `pane-restored-${task}`
  const setPanes = (...panes: string[]) => writeFile(join(scratch, 'panes.json'), JSON.stringify(panes))
  try {
    await drive(fx, session, 5, row => row === task)
    expect(running(session)).toEqual([task])
    if (learned) {
      vi.stubEnv('FAKE_HERDR_AGENT_SESSION', 'yes')
      await fx.tick(session)
      await session.close()
      await fx.markLockHolderDead()
      session = await fx.open('run-a')
    }
    await setPanes(restored)
    vi.stubEnv('FAKE_HERDR_AGENT_SESSION', 'yes')
    if (learned) vi.stubEnv('FAKE_HERDR_RESTORE_WITHOUT_NAME', 'yes')
    await fx.tick(session)
    expect(await fx.lockHeld()).toBe(true)
    if (!learned) {
      // The restored pane stays open after Herdr drops its agent, before the first stop attempt.
      await session.close()
      await fx.markLockHolderDead()
      session = await fx.open('run-a')
      vi.stubEnv('FAKE_HERDR_UNNAMED_RESTORE', 'yes')
      await fx.tick(session)
      expect(await fx.lockHeld()).toBe(true)
    }
    fx.pass(40 * MINUTE)
    if (learned) {
      vi.stubEnv('FAKE_HERDR_CLOSE', 'ignore')
      await fx.tick(session)
      expect(await fx.panes()).toContain(restored)
      expect(await fx.lockHeld()).toBe(true)
      vi.stubEnv('FAKE_HERDR_CLOSE', '')
    }
    await fx.tick(session)
    if (!learned) {
      await fx.tick(session)
      expect(await fx.panes()).toContain(restored)
      expect(await fx.lockHeld()).toBe(true)
      const history = await session.log.events()
      const notices = history.filter(event => event.kind === 'daemon.fault_observed' &&
        event.operation === 'stop expired review round' &&
        event.message.includes('pane close') && event.message.includes(restored))
      expect(notices).toHaveLength(1)
      expect(history.filter(event => event.kind === 'prompt.sent' &&
        (event.slots?.['expiredReviewTask'] === task || event.slots?.['unconfirmedTaskPane'] === task))).toHaveLength(1)
      await setPanes()
      await fx.tick(session)
    }
    expect(await fx.panes()).not.toContain(restored)
    expect(await fx.lockHeld()).toBe(false)
  } finally {
    await session.close()
  }
}, 120_000)

it('notifies the owner once about an ordinary row whose restored pane cannot be proved', async () => {
  vi.stubEnv('FAKE_HERDR_TERMINALS', 'yes')
  const fx = await instance(40)
  const task = 'code-row'
  const pane = 'pane-restored-code-row'
  await fx.add('run-a', task, { class: 'code' })
  let session = await fx.open('run-a')
  const setPanes = (...panes: string[]) => writeFile(join(scratch, 'panes.json'), JSON.stringify(panes))
  try {
    await drive(fx, session, 5, row => row === task)
    await setPanes(pane)
    await fx.tick(session)
    await session.close()
    await fx.markLockHolderDead()
    session = await fx.open('run-a')
    fx.pass(5 * 60 * MINUTE)
    await fx.tick(session)
    expect(running(session)).toEqual([task])
    expect(await fx.lockHeld()).toBe(true)
    const notices = (await session.log.events()).filter(event =>
      event.kind === 'prompt.sent' && event.slots?.['unconfirmedTaskPane'] === task)
    expect(notices).toHaveLength(1)
    expect(await readFile(join(scratch, 'calls.jsonl'), 'utf8')).toContain(`pane close '${pane}'`)
    vi.stubEnv('FAKE_HERDR_UNNAMED_RESTORE', 'yes')
    await fx.tick(session)
    expect(await fx.lockHeld()).toBe(true)
    await setPanes()
    await fx.tick(session)
    expect(await fx.lockHeld()).toBe(false)
  } finally {
    await session.close()
  }
}, 120_000)

it('leaves a personal pane open when an expired row’s session was resumed there', async () => {
  vi.stubEnv('FAKE_HERDR_TERMINALS', 'yes')
  vi.stubEnv('FAKE_HERDR_AGENT_SESSION', 'yes')
  const fx = await instance(40)
  await fx.add('run-a', 'code-row', { class: 'code' })
  const session = await fx.open('run-a')
  const task = 'fix-positronic-317-r1'
  const pane = 'pane-restored-' + task
  try {
    await drive(fx, session, 5, row => row === task)
    vi.stubEnv('FAKE_HERDR_RESTORE_WITHOUT_NAME', 'yes')
    vi.stubEnv('FAKE_PERSONAL_WORKSPACE', 'yes')
    await writeFile(join(scratch, 'panes.json'), JSON.stringify([pane]))
    await fx.tick(session)
    let trace = await readFile(join(scratch, 'calls.jsonl'), 'utf8')
    expect(trace).not.toContain(JSON.stringify(['pane', 'read', pane]).slice(0, -1))

    fx.pass(40 * MINUTE)
    await fx.tick(session)
    expect(await fx.panes()).toContain(pane)
    trace = await readFile(join(scratch, 'calls.jsonl'), 'utf8')
    expect(trace).not.toContain(JSON.stringify(['pane', 'close', pane]))
    expect(await fx.lockHeld()).toBe(true)
    expect(running(session)).toEqual([task])
    const notices = (await session.log.events()).filter(event =>
      event.kind === 'prompt.sent' &&
      (event.slots?.['expiredReviewTask'] === task || event.slots?.['unconfirmedTaskPane'] === task))
    expect(notices).toHaveLength(1)
  } finally {
    await session.close()
  }
}, 120_000)

async function checkStoredDiagnostic(fx: Fixture, session: DaemonSession, message: string, payload: string) {
  const brief = join(fx.folder, 'queue', 'briefs', 'open-positronic-317.md')
  await writeFile(join(fx.own, 'control', 'stop.json'), JSON.stringify({
    kind: 'control', verb: 'stop', runId: 'run-a', origin: { kind: 'human', via: 'cli' },
  }))
  const recap = join(fx.own, 'recaps', 'run-a')
  for (let step = 0; step < 8 && await readFile(recap + '.json').catch(() => null) === null; step += 1) {
    fx.pass(MINUTE)
    await fx.tick(session)
  }
  const files = [brief, ...['.json', '.html', '.md'].map(extension => recap + extension)]
  const log = JSON.stringify(await session.log.events())
  for (const text of [message, ...await Promise.all(files.map(file => readFile(file, 'utf8')))]) {
    expect(text).toMatch(/transport rejected \\?\[redacted\\?\]/)
    expect(text).toMatch(/Authorization: \\?\[redacted\\?\]/)
    expect(text).not.toContain(payload)
    expect(text).not.toContain('fixture-folded')
    expect(text).not.toContain('Z2hpamtsPQ==')
  }
  expect(log).not.toContain(payload)
  expect(log).not.toContain('fixture-folded')
  expect(log).not.toContain('Z2hpamtsPQ==')
}

describe('publication when a round stops', () => {
  it.each(['MERGED', 'CLOSED'])('does not recreate the branch or file a carry row when the PR is %s', async (state) => {
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session, 5, (row) => row.startsWith('fix-'))
      git(fx.remote, 'update-ref', 'refs/heads/main', git(fx.cwd, 'rev-parse', 'HEAD'))
      git(fx.remote, 'update-ref', '-d', 'refs/heads/topic')
      await commit(fx.cwd, 'fixed')
      vi.stubEnv('FAKE_PR_STATE', state)
      fx.pass(40 * MINUTE)
      await fx.tick(session)
      expect(git(fx.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main')
      expect(await fx.laneFiles()).toEqual([])
      expect((await fx.record()).stops).toMatchObject([{ left: null }])
    } finally {
      await session.close()
    }
  }, 120_000)

  it.each([
    ['FAKE_DELETE_BEFORE_PUSH', 'yes', 'could not be pushed'],
    ['FAKE_PR_STATE', 'unavailable', 'the PR state could not be verified'],
    ['FAKE_PR_FORK', 'yes', 'the open PR head could not be verified'],
    ['FAKE_PUSH_URL', 'https://github.com/example-org/other.git', 'the origin push destination could not be matched'],
  ])('leaves unpublished commits alone with %s', async (key, value, detail) => {
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session, 5, (row) => row.startsWith('fix-'))
      const published = git(fx.remote, 'rev-parse', 'topic')
      await commit(fx.cwd, 'fixed')
      vi.stubEnv(key, value)
      const payload = 'fixturePayload.fixtureSignature'
      const diagnostic = [
        '\x1b[31mtransport rejected ghs_42_fixtureHeader.\x1b[0m', payload,
        'Authorization: Bearer', '  fixture-folded',
        'Authorization: Basic YWJj', 'Z2hpamtsPQ==',
      ].join('\n')
      vi.stubEnv('FAKE_GIT_DIAGNOSTIC', diagnostic)
      fx.pass(40 * MINUTE)
      await fx.tick(session)
      expect(git(fx.remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/topic')).toBe(
        key === 'FAKE_DELETE_BEFORE_PUSH' ? '' : published,
      )
      const message = (await fx.record()).stops[0]!.push
      expect(message).toContain(detail)
      if (key === 'FAKE_DELETE_BEFORE_PUSH') await checkStoredDiagnostic(fx, session, message, payload)
    } finally {
      await session.close()
    }
  }, 120_000)

  it('leaves a branch that is not the PR\'s alone', async () => {
    const fx = await instance(40)
    await fx.add('run-a', 'code-row', { class: 'code' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session, 5, (task) => task.startsWith('fix-'))
      git(fx.cwd, 'checkout', '-q', '-b', 'private-work')
      const published = git(fx.cwd, 'rev-parse', 'HEAD')
      git(fx.cwd, 'push', '-q', '-u', 'origin', 'private-work')
      await commit(fx.cwd, 'private')
      fx.pass(40 * MINUTE)
      await fx.tick(session)
      expect(git(fx.remote, 'rev-parse', 'private-work')).toBe(published)
      expect((await fx.record()).stops[0]!.push).toContain('Nothing was pushed: branch private-work')
    } finally {
      await session.close()
    }
  }, 120_000)
})

describe('a daemon that dies between the record and the log', () => {
  it('files each fix once', async () => {
    const fx = await instance()
    await fx.add('run-a', 'code-row', { class: 'code' })
    const session = await fx.open('run-a')
    try {
      await drive(fx, session, 5, (task) => task.startsWith('review-'))
      const log = session.log as unknown as { append: (draft: { kind: string }) => Promise<unknown> }
      const append = log.append.bind(log)
      let died = false
      log.append = (draft) => {
        if (died || draft.kind !== 'sentinel.seen') return append(draft)
        died = true
        return Promise.reject(new Error('the log would not take the line'))
      }
      fx.pass(MINUTE)
      await fx.finish('review-positronic-317', { verdict: 'changes', outcome: 'Fix the parser.' })
      await expect(session.readInputs()).rejects.toThrow('would not take')
      await session.readInputs()

      expect(await fx.laneFiles()).toEqual(['fix-positronic-317-r1.json'])
      expect((await fx.record()).rows.map((row) => row.kind)).toEqual(['code', 'review', 'fix'])
      // An `after-pass` row reads the log, which spells the same answer `FAIL`.
      expect((await session.log.events()).find((event) => event.kind === 'sentinel.seen' && String(event.task) === 'review-positronic-317')).toMatchObject({ verdict: 'FAIL' })
    } finally {
      await session.close()
    }
  }, 120_000)
})

const startedOn = (id: string, model: string, at = START): Event => ({
  id: 'e1', at: instant(at), kind: 'task.started', task: taskId(id), pane: paneId('p'), model, effort: null,
  origin: { kind: 'core', rule: ruleId('test') }, causedBy: null,
}) as unknown as Event

describe('reviewsBeforeSeen', () => {
  const TIERS = { models: [AUTHOR, 'claude-opus-5-5'], suggestion: 'test order; not a measurement' }
  const row = (id: string, extra: Partial<Task> = {}): Task => ({
    id: taskId(id), budget: dollars(1), minutes: mins(60), lock: lockId('shared-repo'), brief: 'b', cwd: absPath('/work/positronic'), class: 'code', ...extra,
  })
  const state = { lane: 'night', runId: 'run-a', reviewTiers: TIERS } as unknown as RunState
  const step = (task: Task, extra: object, model = AUTHOR, elapsed = 10) => reviewsBeforeSeen({
    folder: scratch, state, task, events: [startedOn(String(task.id), model)], now: instant(START + elapsed * MINUTE),
    sentinel: SentinelSchema.parse({
      task: String(task.id), finished_at: new Date(START).toISOString(), elapsed_minutes: 1, status: 'done', outcome: 'Fix the parser.', next: null, produced: [], ...extra,
    }),
  })
  const lane = () => readdir(join(scratch, 'queue', 'night'))
  const record = async () => JSON.parse(await readFile(roundsPath(scratch, PR), 'utf8')) as ReviewRounds

  it('recovers a filed fix after the record write fails and the shared time expires', async () => {
    const author = row('code-row', { minutes: mins(25) })
    const review = row('review-positronic-317', { class: 'review' })
    await step(author, { pr: PR })
    const directory = join(scratch, 'var', 'review-rounds')
    await chmod(directory, 0o500)
    try {
      await expect(step(review, { verdict: 'changes' })).rejects.toThrow('could not file the next round')
      expect(await lane()).toContain('fix-positronic-317-r1.json')
    } finally {
      await chmod(directory, 0o700)
    }
    await step(review, { verdict: 'changes' }, AUTHOR, 16)
    expect(await lane()).toEqual(['fix-positronic-317-r1.json'])
    expect((await record()).rows).toContainEqual({
      task: 'fix-positronic-317-r1', kind: 'fix', after: 'review-positronic-317', minutes: null,
    })
    expect((await record()).stops).toEqual([])
  })

  it('files nothing after a review that says merge', async () => {
    await step(row('code-row'), { pr: PR })
    await step(row('review-positronic-317', { class: 'review' }), { verdict: 'merge' })
    expect(await lane()).toEqual([])
    expect((await record()).stops).toEqual([])
  })

  it.each([['FAIL', 'changes', ['fix-positronic-317-r1.json']], ['PASS', 'merge', []]] as const)(
    'reads the %s an after-pass row waits for as %s', async (verdict, kept, filed) => {
      await step(row('code-row'), { pr: PR })
      await step(row('review-positronic-317', { class: 'review' }), { verdict })
      expect(await lane()).toEqual(filed)
      expect((await record()).rows.find(({ kind }) => kind === 'review')?.verdict).toBe(kept)
    })

  it('files a fix for a review that was filed before rounds were kept', async () => {
    await fileReviewOnce({ folder: scratch, lane: 'night', task: row('code-row'), pr: PR, authorModel: AUTHOR, tiers: TIERS })
    await step(row('review-positronic-317', { class: 'review' }), { verdict: 'changes' })
    const [fix] = JSON.parse(await readFile(join(scratch, 'queue', 'night', 'fix-positronic-317-r1.json'), 'utf8')) as unknown[]
    expect(fix).toMatchObject({ class: 'code', lock: 'shared-repo', cwd: '/work/positronic', budget_minutes: 35, fixes: { task: 'code-row', pr: PR, round: 1 } })
  })

  it('gives the fix the minutes the author and the review left', async () => {
    await step(row('code-row', { agent: { model: AUTHOR } }), { pr: PR })
    await step(row('review-positronic-317', { class: 'review' }), { verdict: 'changes' })
    const [fix] = JSON.parse(await readFile(join(scratch, 'queue', 'night', 'fix-positronic-317-r1.json'), 'utf8')) as unknown[]
    expect(fix).toMatchObject({ budget_minutes: 40, plan_minutes: 35, agent: { model: AUTHOR } })
  })

  it('marks the fix and the row left for later as self-work when the author row was', async () => {
    const filed = async (name: string) => (JSON.parse(await readFile(join(scratch, 'queue', 'night', `${name}.json`), 'utf8')) as object[])[0]
    await step(row('code-row', { selfWork: true }), { pr: PR })
    await step(row('review-positronic-317', { class: 'review' }), { verdict: 'changes' })
    expect(await filed('fix-positronic-317-r1')).toMatchObject({ self_work: true })
    await step(row('fix-positronic-317-r1'), { pr: PR }, 'claude-opus-5-5')
    expect(await filed('open-positronic-317')).toMatchObject({ self_work: true })
  })

  it('stops, and leaves a row, when no model ranks above the one that wrote the fix', async () => {
    await step(row('code-row'), { pr: PR })
    await step(row('review-positronic-317', { class: 'review' }), { verdict: 'changes' })
    await step(row('fix-positronic-317-r1'), { pr: PR }, 'claude-opus-5-5')
    expect(await lane()).toEqual(['open-positronic-317.json'])
    expect((await record()).stops).toMatchObject([{ why: 'no-reviewer' }])
  })

  it('names a record that will not read in the recap', async () => {
    await mkdir(join(scratch, 'var', 'review-rounds'), { recursive: true })
    await writeFile(join(scratch, 'var', 'review-rounds', 'bad.json'), '{')
    expect(await stoppedRoundLines(scratch, 'run-a')).toEqual([{ what: expect.stringContaining('could not be read') }])
  })

})

describe('review round accounting', () => {
  it('counts a row\'s time by its panes, not by the wait between them', () => {
    const events = [
      startedOn('a', AUTHOR), { at: instant(START + 5 * MINUTE), kind: 'task.limit_requeued', task: taskId('a') } as unknown as Event,
      startedOn('a', AUTHOR, START + 60 * MINUTE),
    ]
    expect(minutesRun(events, taskId('a'), instant(START + 63 * MINUTE))).toBe(8)
  })

  it('fits a round into a row name', () => {
    for (const name of [...reviewNamesFor('https://github.com/o/a-very-long-repository-name-indeed/pull/12345', 3), ...reviewNamesFor('not a link', 3)]) {
      expect(name).toMatch(/^review-[a-z0-9-]+-r3$/)
      expect(name.length).toBeLessThanOrEqual(32)
    }
  })
})
