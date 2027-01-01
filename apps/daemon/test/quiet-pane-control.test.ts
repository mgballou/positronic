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
import type { BootDependencies, DaemonSession } from '../src/main.js'
import { trustCodexCwds } from './support/codex-trust.js'

const cli = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))
const exec = promisify(execFile)
const RUN = 'pane-control-run'
const TASK = 'quiet-row'
const SECOND_TASK = 'second-row'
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

async function scratchConfig(home: string, folder: string, timed: boolean, concurrency: number) {
  const answers = ['test-instance', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  const cutoff = new Date(START + mins(300))
  const until = [cutoff.getHours(), cutoff.getMinutes()].map(value => String(value).padStart(2, '0')).join(':')
  config.lanes.push({ name: 'night', at: '23:00', on: true, concurrency, ...(timed ? { until } : {}) })
  config.pools = { codex: { concurrency } }
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)
  return config
}

async function writeSentinel(state: string, instance: string, now: number, task: string) {
  const sentinels = join(state, 'positronic', instance, 'sentinels')
  await mkdir(sentinels, { recursive: true })
  const path = join(sentinels, `${task}.json`)
  await writeFile(path, JSON.stringify({
    task, finished_at: new Date(now).toISOString(), elapsed_minutes: 10,
    status: 'done', outcome: 'The work is complete.', next: null, produced: [],
    checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read the result.' }],
  }))
  const finishedAt = new Date(now)
  await utimes(path, finishedAt, finishedAt)
}

function taskPane(blockOnThirdRefusal: boolean) {
  let screen = SCREEN
  let blocked: { command: string | null } | undefined
  let refusals = 0
  let refusing = false
  const paint = (value: string, command?: string | null) => {
    screen = value
    blocked = command === undefined ? undefined : { command }
  }
  return {
    paint,
    observe: async () => ({ kind: 'open' as const, screen, ...(blocked === undefined ? {} : { blocked }) }),
    refuse: (value: boolean) => { refusing = value },
    prompt(to: string) {
      if (to !== TASK || !refusing) return
      if (blockOnThirdRefusal && ++refusals === 3) {
        paint('Permission required\nCommand: ls sample\nAllow once?\nChoose an option', 'ls sample')
      }
      throw new Error('pane rejected the prompt')
    },
  }
}

type FixtureOptions = {
  minutes?: number; timed?: boolean; concurrency?: number
  blockOnThirdRefusal?: boolean; reportBack?: BootDependencies['reportBack']
}

async function fixture(
  onTestFinished: (cleanup: () => Promise<void>) => void,
  { minutes = 90, timed = false, concurrency = 1, blockOnThirdRefusal = false, reportBack }: FixtureOptions = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-quiet-pane-'))
  let session: DaemonSession | undefined
  onTestFinished(async () => {
    try { await session?.close() }
    finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) }
  })
  const { home, folder, state, env } = await scratchEnv(root)
  vi.stubEnv('XDG_STATE_HOME', state)
  const config = await scratchConfig(home, folder, timed, concurrency)

  let now = START
  const pane = taskPane(blockOnThirdRefusal)
  let background = false
  const sentKeys: string[][] = []
  const messages: { to: string; body: string; minute: number }[] = []
  const adapter: IntegrationAdapter = {
    start: async ({ name }) => ({ runner: `fake:${name}` }), readiness: () => ({ kind: 'ready' }), usage: () => null,
    backgroundCommand: () => background ? 'Building the project' : null,
  }
  const open = () => boot(['--config', folder, '--lane', 'night', '--run', RUN], env, {
    locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now, taskAdapters: { codex: adapter }, hasTaskPane: async () => true,
    sendPrompt: async (to, body) => {
      messages.push({ to, body, minute: (now - START) / mins(1) })
      pane.prompt(to)
    },
    observePane: pane.observe,
    ...(reportBack === undefined ? {} : { reportBack }),
    probeHarness: async () => { throw new Error('no Herdr in this test') },
    herdrRun: (_program, args) => {
      if (args.includes('send-keys')) sentKeys.push([...args])
      return '{}'
    },
  })
  const current = () => session!
  session = await open()
  const addRow = async (task: string) => current().log.append({
    kind: 'queue.edited', at: instant(now),
    edit: { kind: 'add', task: {
      id: taskId(task), budget: dollars(1), minutes: mins(minutes), lock: lockId(`test-${task}`),
      cwd: absPath(folder), brief: 'Do the row.', agent: { kind: 'codex', model: 'gpt-5.5', pool: 'codex' },
    }, origin: { kind: 'human', via: 'cli' } },
    outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
  })
  await addRow(TASK)
  expect(await session.dispatch(await session.nextDecision())).toBe('dispatched')
  expect(session.state.running).toHaveLength(1)
  expect(session.state.locks).toHaveLength(1)
  messages.length = 0
  return {
    current, sentKeys, addRow,
    get attempts() { return messages.filter(({ to, body }) => to !== TASK || RETRIED_PROMPTS.some(prompt => body.endsWith(prompt))) },
    get taskPrompts() { return messages.filter(({ to }) => to === TASK || to === SECOND_TASK) },
    paint: pane.paint,
    background: (value: boolean) => { background = value },
    at: (minute: number) => { now = START + mins(minute) },
    refuse: pane.refuse,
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
    finish: (task = TASK) => writeSentinel(state, config.name, now, task),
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

it('keeps the block seen during the third prompt refusal across a restart before the next tick', async ({ onTestFinished }) => {
  const reports: string[] = []
  const run = await fixture(onTestFinished, {
    blockOnThirdRefusal: true,
    reportBack: { resolver: { resolve: () => 'test-instance' }, deliver: (_pane, body) => { reports.push(body) } },
  })
  run.refuse(true)
  for (const minute of [20, 21, 23]) {
    run.at(minute)
    await run.tick()
  }
  expect(run.attempts.filter(({ to }) => to === TASK).map(({ minute }) => minute)).toEqual([20, 21, 23])
  const events = await run.current().log.events()
  expect(events.filter(event => event.kind === 'task.pane_wait'
    || (event.kind === 'prompt.putting' && event.slots?.['failedRowPrompt'] === 'quiet-task'))).toMatchObject([
    { kind: 'task.pane_wait', at: START + mins(23), wait: 'blocked', command: 'ls sample' },
    { kind: 'prompt.putting', prompt: 'agent-blocked' },
  ])

  run.paint('', null)
  await run.restart()
  for (const minute of [23 + 1 / 60, 28 - 1 / 60]) {
    run.at(minute)
    await run.tick()
  }
  expect(reports).toEqual([])
  run.at(28)
  await run.tick()
  expect(reports).toEqual([expect.stringMatching(/fake:quiet-row for 5 minutes[\s\S]*Command: ls sample/)])
  await run.restart()
  run.at(29)
  await run.tick()
  expect(reports).toHaveLength(1)
}, 60_000)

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

for (const evidence of ['screen paint', 'background command'] as const) {
  it(`nudges a row rescued by ${evidence} at its next quiet spell, even after a restart`, async ({ onTestFinished }) => {
    const run = await fixture(onTestFinished, { minutes: 600 })
    run.refuse(true)
    for (const minute of [20, 21, 23]) {
      run.at(minute)
      await run.tick()
    }
    run.refuse(false)
    run.background(evidence === 'background command')
    for (const minute of [25, 40, 180]) {
      run.at(minute)
      if (evidence === 'screen paint') run.paint(`Work in progress at minute ${minute}`)
      await run.tick()
    }
    if (evidence === 'background command') {
      expect(run.current().state.background).toEqual([{ task: TASK, at: START + mins(180) }])
    }
    expect(run.current().state.rowPromptRetries).toEqual([])
    run.background(false)
    await run.restart()
    run.at(199)
    await run.tick()
    run.at(200)
    await run.tick()
    expect(run.attempts.filter(({ to }) => to === TASK).map(({ minute }) => minute)).toEqual([20, 21, 23, 200])
    expect(run.current().state.locks).toHaveLength(1)
    run.at(220)
    await run.tick()
    expect(run.current().state.abandoned).toMatchObject([{ task: TASK, why: 'quiet-after-nudge' }])
  }, 60_000)
}

it('gives rows started before and after a hold their own wrap-up and grace period', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished, { timed: true, minutes: 60, concurrency: 2 })
  const deadline = run.current().state.deadline
  if (deadline === null) throw new Error('the fixture must have a cutoff')
  const cutoff = (deadline - START) / mins(1)

  run.at(20)
  await run.control('ground')
  run.at(140)
  await run.control('unground')
  await run.addRow(SECOND_TASK)
  run.paint('Working after the hold')
  await run.tick()
  expect(run.current().state.running.map(row => row.task.id)).toEqual([TASK, SECOND_TASK])

  const expectWrapUp = (task: string, minute: number) => {
    const slots = { task, cutoff: new Date(START + mins(minute + 30)).toISOString() }
    const body = render(promptFor('wrap-up'), slots).body
    expect(run.taskPrompts.filter(prompt => prompt.to === task && prompt.body.endsWith(body)))
      .toEqual([{ to: task, body: expect.stringContaining(body), minute }])
  }

  run.at(cutoff)
  run.paint('Working at the lane cutoff')
  await run.tick()
  expectWrapUp(SECOND_TASK, cutoff)
  expect(run.current().state.running.find(row => row.task.id === TASK)?.wrapUpAsked).toBeUndefined()
  run.at(cutoff + 29)
  run.paint('Working through wrap-up')
  await run.tick()
  expect(run.current().state.locks).toHaveLength(2)
  run.at(cutoff + 30)
  await run.tick()
  expect(run.current().state.abandoned).toMatchObject([{ task: SECOND_TASK, why: 'deadline' }])
  expect(run.current().state.running.map(row => row.task.id)).toEqual([TASK])
  run.at(cutoff + 120)
  run.paint('Working at the held row cutoff')
  await run.tick()
  expectWrapUp(TASK, cutoff + 120)
  run.at(cutoff + 149)
  await run.tick()
  expect(run.current().state.locks).toHaveLength(1)
  run.at(cutoff + 150)
  await run.tick()
  expect(run.current().state.abandoned).toMatchObject([
    { task: SECOND_TASK, why: 'deadline' },
    { task: TASK, why: 'deadline' },
  ])
}, 60_000)

it('keeps staged supervision prompts off a quiet pane during a hold', async ({ onTestFinished }) => {
  const run = await fixture(onTestFinished)
  run.at(1)
  await run.control('ground')
  for (const minute of [10, 20, 30, 40, 50, 60]) {
    run.at(minute)
    await run.tick()
  }
  expect(run.taskPrompts).toEqual([])
  expect(run.current().state.locks).toHaveLength(1)
}, 60_000)
