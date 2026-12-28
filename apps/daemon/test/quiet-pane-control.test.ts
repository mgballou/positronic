import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it, vi } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { QUEUE_FILE_SOURCE, absPath, dollars, instant, lockId, mins, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { trustCodexCwds } from './support/codex-trust.js'

const cli = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))
const exec = promisify(execFile)
const RUN = 'pane-control-run'
const TASK = 'quiet-row'
const START = 1_800_000_000_000
const SCREEN = 'Working notes\n\nWaiting for a response'
const RETRIED_PROMPTS = (['quiet-task', 'continue-after-limit'] as const).map(prompt =>
  render(promptFor(prompt), { task: TASK, runId: RUN }).body)
const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const

async function scratchEnv(root: string) {
  const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state'), bin = join(root, 'bin')
  const env = {
    HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'),
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  }
  await Promise.all([
    ...[home, folder, bin].map(dir => mkdir(dir)),
    ...Object.entries(env).filter(([key]) => key.startsWith('XDG_')).map(([, dir]) => mkdir(dir)),
  ])
  await Promise.all(['herdr', 'gh', 'systemctl'].map(tool =>
    writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })))
  return { home, folder, state, env }
}

async function scratchConfig(home: string, folder: string, timed: boolean) {
  const answers = ['test-instance', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true, ...(timed ? { until: '08:00' } : {}) })
  config.pools = { codex: { concurrency: 1 } }
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)
  return config
}

async function writeSentinel(state: string, instance: string, now: number) {
  const sentinels = join(state, 'positronic', instance, 'sentinels')
  await mkdir(sentinels, { recursive: true })
  const path = join(sentinels, `${TASK}.json`)
  await writeFile(path, JSON.stringify({
    task: TASK, finished_at: new Date(now).toISOString(), elapsed_minutes: 10,
    status: 'done', outcome: 'The work is complete.', next: null, produced: [],
    checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read the result.' }],
  }))
  const finishedAt = new Date(now)
  await utimes(path, finishedAt, finishedAt)
}

async function fixture(
  onTestFinished: (cleanup: () => Promise<void>) => void,
  { minutes = 90, timed = false }: { minutes?: number; timed?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-quiet-pane-'))
  let session: DaemonSession | undefined
  onTestFinished(async () => {
    try { await session?.close() }
    finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) }
  })
  const { home, folder, state, env } = await scratchEnv(root)
  vi.stubEnv('XDG_STATE_HOME', state)
  const config = await scratchConfig(home, folder, timed)

  let now = START
  let refuse = false
  const sentKeys: string[][] = []
  const attempts: { to: string; body: string; minute: number }[] = []
  const adapter: IntegrationAdapter = {
    start: async () => ({ runner: 'fake:quiet-row' }), readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const open = () => boot(['--config', folder, '--lane', 'night', '--run', RUN], env, {
    locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now, taskAdapters: { codex: adapter }, hasTaskPane: async () => true,
    sendPrompt: async (to, body) => {
      if (to !== TASK || RETRIED_PROMPTS.some(prompt => body.endsWith(prompt))) {
        attempts.push({ to, body, minute: (now - START) / mins(1) })
      }
      if (to === TASK && refuse) throw new Error('pane rejected the prompt')
    },
    observePane: async () => ({ kind: 'open', screen: SCREEN }),
    probeHarness: async () => { throw new Error('no Herdr in this test') },
    herdrRun: (_program, args) => {
      if (args.includes('send-keys')) sentKeys.push([...args])
      return '{}'
    },
  })
  const current = () => session!
  session = await open()
  await session.log.append({
    kind: 'queue.edited', at: instant(now),
    edit: { kind: 'add', task: {
      id: taskId(TASK), budget: dollars(1), minutes: mins(minutes), lock: lockId('test-work'),
      cwd: absPath(folder), brief: 'Do the row.', agent: { kind: 'codex', pool: 'codex' },
    }, origin: { kind: 'human', via: 'cli' } },
    outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
  })
  expect(await session.dispatch(await session.nextDecision())).toBe('dispatched')
  expect(session.state.running).toHaveLength(1)
  expect(session.state.locks).toHaveLength(1)
  attempts.length = 0
  return {
    current, attempts, sentKeys,
    at: (minute: number) => { now = START + mins(minute) },
    refuse: (value: boolean) => { refuse = value },
    control: async (verb: 'ground' | 'unground' | 'stop') => {
      await exec(process.execPath, ['--import', 'tsx', cli, verb, '--run', RUN, '--instance', config.name], { env, timeout: 10_000 })
      expect((await current().readInputs()).applied).toBe(1)
    },
    tick: async () => {
      await current().readInputs()
      await current().observeTasks()
      await current().dispatch(await current().nextDecision())
    },
    restart: async () => { await current().close(); session = await open() },
    limitUntil: async (minute: number) => {
      const until = instant(START + mins(minute))
      await current().log.append({
        kind: 'task.limited', at: instant(now), task: taskId(TASK), pane: paneId('fake:quiet-row'),
        detail: 'Synthetic usage limit.', until, resets: until, origin, causedBy: null,
      })
    },
    finish: () => writeSentinel(state, config.name, now),
  }
}

for (const prompt of ['nudge', 'continue'] as const) {
  it(`spaces refused ${prompt} prompts and tells the owner once, retaining the pane and lock for inspection`, async ({ onTestFinished }) => {
    const run = await fixture(onTestFinished)
    if (prompt === 'continue') await run.limitUntil(20)
    run.refuse(true)
    run.at(20)
    await run.tick()
    await run.restart()
    run.at(20 + 1 / 60)
    await run.tick()
    run.at(21)
    await run.tick()
    run.at(22)
    await run.tick()
    run.at(23)
    await run.tick()
    expect(run.attempts.filter(({ to }) => to === TASK).map(({ minute }) => minute)).toEqual([20, 21, 23])
    const notices = () => run.attempts.filter(({ to, body }) => to === 'test-instance-runner' && body.includes('could not take its prompt'))
    expect(notices()).toEqual([{ to: 'test-instance-runner', minute: 23, body: expect.stringMatching(/quiet-row.*fake:quiet-row.*Waiting for a response/) }])
    expect(run.current().state.running).toHaveLength(1)
    expect(run.current().state.locks).toHaveLength(1)
    await run.restart()
    run.at(42)
    await run.tick()
    expect(notices()).toHaveLength(1)
    expect(run.sentKeys).toEqual([])
    expect(run.current().state.locks).toHaveLength(1)
    run.at(43)
    await run.tick()
    expect(run.current().state.abandoned).toMatchObject([{ task: TASK, why: 'prompt-never-landed' }])
    expect(run.current().state.locks).toEqual([])
  }, 60_000)
}

it('resumes the usual post-nudge clock when a retry lands', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished)
  run.refuse(true)
  run.at(20)
  await run.tick()
  run.refuse(false)
  run.at(20 + 1 / 60)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toHaveLength(1)
  run.at(21)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toHaveLength(2)
  run.at(40)
  await run.tick()
  expect(run.current().state.running).toHaveLength(1)
  run.at(41)
  await run.tick()
  expect(run.current().state.abandoned).toMatchObject([{ task: TASK, why: 'quiet-after-nudge' }])
}, 60_000)

it('preserves the remaining quiet time across a hold and a reopened daemon', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished)
  run.at(15)
  await run.control('ground')
  run.at(25)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toEqual([])
  await run.restart()
  run.at(75)
  await run.tick()
  expect(run.current().state.locks).toHaveLength(1)
  await run.control('unground')
  run.at(79)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toEqual([])
  run.at(80)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toHaveLength(1)
}, 60_000)

it('lets stop end a hold without charging the elapsed hold time to a running row', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished, { minutes: 25 })
  run.at(19)
  await run.control('ground')
  run.at(90)
  await run.control('stop')
  await run.tick()
  expect(run.current().state.stopped).not.toBeNull()
  expect(run.current().state.locks).toHaveLength(1)
  expect(run.attempts.filter(({ to }) => to === TASK)).toEqual([])
  run.at(91)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toHaveLength(1)
  run.at(95)
  await run.tick()
  expect(run.current().state.running).toHaveLength(1)
  run.at(96)
  await run.tick()
  expect(run.current().state.abandoned).toMatchObject([{ task: TASK, why: 'no-signal-past-backstop' }])
}, 60_000)

it('counts overlapping usage and operator holds only once toward the row backstop', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished, { minutes: 30 })
  run.at(10)
  await run.control('ground')
  run.at(15)
  await run.limitUntil(30)
  run.at(40)
  await run.tick()
  await run.control('unground')
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toHaveLength(1)
  run.at(59)
  await run.tick()
  expect(run.current().state.locks).toHaveLength(1)
  run.at(60)
  await run.tick()
  expect(run.current().state.abandoned).toMatchObject([{ task: TASK, why: 'no-signal-past-backstop' }])
}, 60_000)

it('reads a completed row’s sentinel during a hold after its ordinary backstop', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished, { minutes: 25 })
  run.at(19)
  await run.control('ground')
  run.at(21)
  await run.tick()
  expect(run.attempts.filter(({ to }) => to === TASK)).toEqual([])
  run.at(60)
  await run.tick()
  expect(run.current().state.running).toHaveLength(1)
  await run.finish()
  await run.tick()
  expect(run.current().state.sentinels).toMatchObject([{ task: TASK, outcome: 'The work is complete.' }])
  expect(run.current().state.running).toEqual([])
  expect(run.current().state.locks).toEqual([])
  expect(run.current().state.grounded).not.toBeNull()
}, 60_000)


it('keeps a timed row past the shared cutoff while grounded', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished, { timed: true })
  const deadline = run.current().state.deadline
  if (deadline === null) throw new Error('the fixture must have a cutoff')
  const cutoffMinute = (deadline - START) / mins(1)
  await run.control('ground')
  run.at(cutoffMinute + 31)
  await run.tick()
  expect(run.current().state.locks).toHaveLength(1)
  await run.control('unground')
  await run.tick()
  expect(run.current().state.locks).toHaveLength(1)
}, 60_000)
