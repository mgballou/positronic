import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

import { absPath, dollars, instant, mins, QUEUE_FILE_SOURCE, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { lastSignalOf } from '../../../packages/deciding/src/event.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { trustCodexCwds } from './support/codex-trust.js'

const run = 'synthetic-night'
const rows = Array.from({ length: 14 }, (_, index) => `row-${index}`)

async function scratchInstance() {
  const root = await mkdtemp(join(tmpdir(), 'run-log-size-'))
  const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state'), bin = join(root, 'bin')
  const env = {
    HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'), PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  }
  await Promise.all([home, folder, bin, ...Object.entries(env)
    .filter(([key]) => key.startsWith('XDG_')).map(([, dir]) => dir)].map(dir => mkdir(dir)))
  await Promise.all(['herdr', 'gh', 'systemctl'].map(tool =>
    writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })))
  return { root, home, folder, state, env }
}

async function night(onTestFinished: (cleanup: () => Promise<void>) => void, realClock = false) {
  const { root, home, folder, state, env } = await scratchInstance()
  const answers = ['log-size', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true, concurrency: rows.length })
  config.pools = { codex: { concurrency: 4 } }
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)
  let now = 1_800_000_000_000
  let withinTick = 0
  const clock = () => realClock ? Date.now() : now + withinTick++
  let frame = 0
  let working = true
  let closed: string | undefined
  const prompts: { to: string; body: string }[] = []
  const open = () => boot(['--config', folder, '--lane', 'night', '--run', run], env, {
    locks: machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) }),
    now: clock,
    taskAdapters: { codex: {
      start: async ({ name }) => ({ runner: `fake:${name}` }),
      readiness: () => ({ kind: 'ready' }), usage: () => null,
    } },
    hasTaskPane: async () => true,
    sendPrompt: async (to, body) => { prompts.push({ to, body }) },
    observePane: async pane => pane === closed ? { kind: 'closed' } : ({
      kind: 'open', working,
      screen: `${'Reading the sample input and writing the example report.\n'.repeat(35)}Frame ${frame} in ${pane}`,
    }),
    probeHarness: async () => undefined,
    herdrRun: () => '{}',
    measureDisk: async () => 1n << 50n,
    pullRequests: async () => [],
  })
  let session = await open()
  onTestFinished(async () => {
    try { await session.close() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  for (const row of rows) {
    await session.log.append({
      kind: 'queue.edited', at: instant(clock()), origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
      outcome: { kind: 'applied' }, edit: {
        kind: 'add', origin: { kind: 'human', via: 'cli' }, task: {
          id: taskId(row), cwd: absPath(folder), budget: dollars(1), minutes: mins(300), lock: null,
          brief: 'Prepare the sample report.', agent: { kind: 'codex', model: 'gpt-5.5', pool: 'codex' },
        },
      },
    })
  }
  return {
    root, folder, env,
    path: join(state, 'positronic', config.name, 'runs', run, 'log.jsonl'),
    current: () => session,
    now: clock,
    prompts,
    working: (value: boolean) => { working = value },
    closePane: (pane: string | undefined) => { closed = pane },
    restart: async () => { await session.close(); session = await open() },
    tick: async (advance = 1_000, repaint = true) => {
      if (realClock) await sleep(advance)
      now += advance
      withinTick = 0
      if (repaint) frame += 1
      await session.readInputs()
      await session.observeTasks()
      const decision = await session.nextDecision()
      await session.reportBlocked()
      await session.dispatch(decision)
      return decision
    },
  }
}

it('keeps four repainting panes and ten waiting rows within the nightly log budget', async ({ onTestFinished }) => {
  const daemon = await night(onTestFinished)
  for (let tick = 0; tick < 8; tick += 1) await daemon.tick()
  expect(daemon.current().state.running).toHaveLength(4)
  expect(daemon.current().state.runnerWaits).toHaveLength(10)
  const before = await daemon.current().log.events()
  const size = (await stat(daemon.path)).size
  for (let tick = 0; tick < 60; tick += 1) await daemon.tick()
  const events = (await daemon.current().log.events()).slice(before.length)
  const growth = {
    bytes: (await stat(daemon.path)).size - size,
    events: events.length,
    progress: events.filter(event => event.kind === 'progress.seen').length,
    painted: events.filter(event => event.kind === 'signal.seen' && event.signal.kind === 'pane-painted').length,
    waits: events.filter(event => event.kind === 'runner.waited').length,
    waitSamples: events.filter(event => String(event.kind) === 'runner.waits_observed').length,
  }
  const output = process.env['LOG_GROWTH_TRACE_FILE']
  if (output !== undefined) await writeFile(`${output}-size.json`, JSON.stringify(growth))
  expect(growth.bytes, JSON.stringify(growth)).toBeLessThan(76_000)
  expect(growth).toMatchObject({ events: 300, progress: 240, painted: 0, waits: 0, waitSamples: 60 })
})

it('replays an older log in place and keeps its last paint and wait start across restart', async ({ onTestFinished }) => {
  const daemon = await night(onTestFinished)
  for (let tick = 0; tick < 8; tick += 1) await daemon.tick()
  const { task } = daemon.current().state.running[0]!
  const at = instant(daemon.now())
  const log = daemon.current().log
  await log.append({
    at, kind: 'progress.seen', task: task.id, signal: { kind: 'new-output', evidence: 'Reading the sample.\nAn older screen.' },
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  })
  const paint = { kind: 'pane-painted', at } as const
  await log.append({ at, kind: 'signal.seen', task: task.id, signal: paint })
  const wait = daemon.current().state.runnerWaits[0]!
  expect(wait).toBeDefined()
  await log.append({
    at, kind: 'runner.waited', task: wait.task, pool: wait.pool, chainIndex: wait.chainIndex,
    since: wait.since, waitedSeconds: 5, origin: { kind: 'core', rule: ruleId('start-task') }, causedBy: null,
  })
  const oldBytes = await readFile(daemon.path)
  await daemon.restart()
  expect(lastSignalOf(daemon.current().state, task.id)).toEqual(paint)
  expect(daemon.current().state.runnerWaits.find(item => item.task === wait.task)).toEqual(wait)
  expect((await readFile(daemon.path)).subarray(0, oldBytes.length)).toEqual(oldBytes)
})

/** Trace commands before dispatch and the prompts the daemon actually sent after it. */
async function randomHistory(daemon: Awaited<ReturnType<typeof night>>, seed: number) {
  const trace = []
  let random = seed
  const next = () => {
    random = (Math.imul(1_664_525, random) + 1_013_904_223) >>> 0
    return random >>> 16
  }
  let through = 0
  for (let step = 0; step < 44; step += 1) {
    if (step > 8 && next() % 7 === 0) await daemon.restart()
    daemon.working(step < 12 || (step > 26 && next() % 3 !== 0))
    daemon.closePane(step > 30 && next() % 9 === 0 ? daemon.current().state.running[0]?.pane : undefined)
    const repaint = step < 12 || (step > 26 && next() % 2 === 0)
    const advance = step === 21 || step === 24 ? mins(20) : 997 + next() % 7
    const decision = await daemon.tick(advance, repaint)
    const { running, runnerWaits, poolStats, signals, rowPromptRetries } = daemon.current().state
    trace.push({
      phase: decision.phase, commands: decision.commands,
      prompts: daemon.prompts.slice(through),
      running: running.map(row => [row.task.id, row.pane, row.since, row.waitedSeconds]),
      waits: [...runnerWaits].sort((a, b) => a.task.localeCompare(b.task)),
      poolStats, signals, rowPromptRetries,
    })
    through = daemon.prompts.length
  }
  return trace
}

for (const seed of [5, 47, 162, 673, 1151, 2191]) {
  it(`keeps the same decisions and prompts through restarts for history ${seed}`, async ({ onTestFinished }) => {
    const daemon = await night(onTestFinished)
    const trace = await randomHistory(daemon, seed)
    const path = process.env['LOG_GROWTH_TRACE_FILE']
    if (path !== undefined) {
      await writeFile(`${path}-${seed}.json`, JSON.stringify(trace, null, 2).replaceAll(daemon.root, '<scratch>'))
    }
    expect(trace.flatMap(tick => tick.commands)).toContainEqual(expect.objectContaining({ kind: 'start-task' }))
  }, 60_000)
}

const binary = process.env['LOG_GROWTH_BUILT_CLI']
if (binary !== undefined) {
  it('shows a live synthetic run and its recap through the release binary', async ({ onTestFinished }) => {
    const daemon = await night(onTestFinished, true)
    for (let tick = 0; tick < 8; tick += 1) await daemon.tick()
    const exec = promisify(execFile)
    const options = { env: daemon.env, timeout: 10_000 }
    const status = await exec(binary, ['status', '--folder', daemon.folder], options)
    expect(status.stdout).toMatch(/14 rows/)
    const v1 = await exec(binary, ['status', '--json', '--version', '1', '--folder', daemon.folder], options)
    const { blockers, rows } = JSON.parse(v1.stdout)
    const { runnerWaits } = blockers
    expect(runnerWaits).toHaveLength(10)
    expect(rows).toHaveLength(14)
    const session = daemon.current()
    await session.dispatch({ phase: 'dispatching', events: [], commands: [{ kind: 'publish', recap: 'night' }] })
    const recap = await exec(binary, ['recap', run, '--folder', daemon.folder], options)
    expect(recap.stdout).toContain('row-0')
    const path = process.env['LOG_GROWTH_TRACE_FILE']
    if (path !== undefined) {
      await writeFile(`${path}-cli.json`, JSON.stringify({
        status: status.stdout, tasks: rows.map(({ id }: { id: string }) => id), waiting: runnerWaits.length,
        recap: recap.stdout.replaceAll(daemon.root, '<scratch>'),
      }, null, 2))
    }
  })
}
