/** An agent that is done but cannot say so answers every ask. The daemon must stop asking and tell the run owner. */

import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { QUEUE_FILE_SOURCE, absPath, dollars, mins, taskId } from '../../../packages/deciding/src/index.js'
import { tmuxControl, tmuxName } from '../../../packages/hosts/src/panes.js'
import { hostShell, quote } from '../../../packages/hosts/src/transport.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'
import { trustCodexCwds } from './support/codex-trust.js'

it('asks an idle agent twice in 26 minutes, then logs one notice to the run owner', async ({ onTestFinished }) => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-status-asks-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.pools = { codex: { concurrency: 1 } }
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)

  let now = 1_800_000_000_000
  // The last screen stays; the one before it is read once.
  let screens = ['Finished the work.']
  const sent: { readonly to: string; readonly body: string }[] = []
  const adapter: IntegrationAdapter = {
    start: async (request) => ({ runner: `fake:${request.name ?? ''}` }), readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'idle-run'], { HOME: home, XDG_STATE_HOME: state }, {
    locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now, taskAdapters: { codex: adapter }, hasTaskPane: async () => true,
    // One read finds the prompt just put, the next finds the answer.
    sendPrompt: async (to, body) => {
      sent.push({ to, body })
      if (to === 'idle-row') screens = ['', `\n\n• The sentinel path is read-only (${sent.length}).`].map((reply) => `› ${body}${reply}\n\n› Ask for anything`)
    },
    observePane: async () => ({ kind: 'open', screen: (screens.length > 1 ? screens.shift() : screens[0]) ?? '', working: false }),
    probeHarness: async () => { throw new Error('no Herdr in this test') },
  })
  try {
    await session.log.append({
      kind: 'queue.edited', at: session.now,
      edit: { kind: 'add', task: {
        id: taskId('idle-row'), budget: dollars(1), minutes: mins(60), lock: null, cwd: absPath(folder), brief: 'Do the row.', agent: { kind: 'codex', model: 'gpt-5.5', pool: 'codex' },
      }, origin: { kind: 'human', via: 'cli' } },
      outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
    })
    expect(await session.dispatch(await session.nextDecision())).toBe('dispatched')
    for (const end = now + 26 * 60_000; now < end; now += 3_000) await session.observeTasks()

    const events = await session.log.events()
    expect(events.map(({ kind }) => kind).filter((kind) => /^task\.(status_asked|approach_asked|stuck)$/.test(kind)))
      .toEqual(['task.status_asked', 'task.approach_asked', 'task.stuck'])
    expect(events.flatMap((event) => event.kind === 'prompt.sent' ? [[event.prompt, String(event.to)]] : [])).toEqual([
      ['task-brief', 'idle-row'], ['status-check', 'idle-row'], ['approach-change', 'idle-row'], ['agent-blocked', 'nova-runner'],
    ])
    expect(sent.filter(({ to }) => to === 'nova-runner')).toEqual([
      { to: 'nova-runner', body: expect.stringContaining('The sentinel path is read-only (3).') },
    ])
  } finally {
    await session.close()
  }
}, 60_000)

const ROW = 'sample-row'
const START = 1_800_000_000_000
const ASK_KINDS = ['status-check', 'approach-change'] as const
const asks = ASK_KINDS.map(prompt => render(promptFor(prompt), { task: ROW }).body)
const tmuxAvailable = spawnSync('tmux', ['-V'], { timeout: 2_000 }).status === 0

async function daemonFixture(cleanup: (fn: () => Promise<void>) => void, width?: number) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-ask-replay-'))
  let session: DaemonSession | undefined
  let closeTmux = () => {}
  cleanup(async () => {
    try { await session?.close() } finally {
      closeTmux()
      await rm(root, { recursive: true, force: true })
    }
  })
  const home = join(root, 'home'), folder = join(root, 'instance'), work = join(root, 'work'), bin = join(root, 'bin')
  const state = join(root, 'state')
  const env = {
    HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'), PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  }
  const queue = join(folder, 'queue', 'night')
  await Promise.all([mkdir(home), mkdir(work), mkdir(bin), mkdir(queue, { recursive: true }),
    ...Object.entries(env).filter(([key]) => key.startsWith('XDG_')).map(([, dir]) => mkdir(dir))])
  await Promise.all(['herdr', 'gh', 'systemctl'].map(tool =>
    writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })))
  const answers = ['sample', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true })
  config.pools = { codex: { concurrency: 1 } }
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, work)
  await writeFile(join(queue, 'rows.json'), JSON.stringify([{
    name: ROW, cwd: work, lock: null, brief: 'Inspect the sample.', plan_minutes: 500, budget_minutes: 550, cost_budget: 1, reviews: { pr: 'https://github.com/example/project/pull/1' }, agent: { kind: 'codex', model: 'gpt-5.5', pool: 'codex' },
  }]))

  const pane = tmuxName('trial', ROW)
  const control = width === undefined ? undefined : await tmuxFixture(root, env, pane, width, close => { closeTmux = close })
  let now = START, screen = 'Waiting for a dependency.', failures = 0
  const messages: { prompt: string; at: number; delivered: boolean }[] = []
  const adapter: IntegrationAdapter = {
    start: async () => ({ runner: pane }), readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const open = async () => {
    session = await boot(['--config', folder, '--lane', 'night', '--run', 'ask-replay'], env, {
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
      now: () => now, taskAdapters: { codex: adapter }, hasTaskPane: async () => true,
      herdrRun: () => '{}', probeHarness: async () => { throw new Error('no Herdr in this test') },
      observePane: async () => control?.observe(pane) ?? { kind: 'open', screen, working: false },
      sendPrompt: async (to, body) => {
        const kind = ASK_KINDS[asks.indexOf(body)]
        if (to === ROW) {
          await control?.sendPrompt(ROW, body)
          if (kind === undefined) return
          messages.push({ prompt: kind, at: (now - START) / 1_000, delivered: true })
          if (control === undefined) screen = `› ${body}`
        } else if (body.includes('The run has stopped asking.')) {
          const delivered = failures-- <= 0
          messages.push({ prompt: 'owner notice', at: (now - START) / 1_000, delivered })
          if (!delivered) throw new Error('owner pane temporarily unavailable')
        }
      },
    })
  }
  await open()
  await session!.readInputs()
  const decision = await session!.nextDecision()
  expect(decision.commands, JSON.stringify((await session!.log.events()).map(event =>
    'why' in event ? [event.kind, event.why] : event.kind))).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'start-task' })]))
  expect(await session!.dispatch(decision)).toBe('dispatched')
  return {
    current: () => session!, messages,
    paint: (value: string) => { screen = value },
    refuseNotices: (count: number) => { failures = count },
    tick: async (seconds: number) => { now = START + seconds * 1_000; await session!.observeTasks() },
    restart: async () => { await session!.close(); await open() },
  }
}

async function tmuxFixture(
  root: string, env: Readonly<Record<string, string>>, pane: string, width: number, cleanup: (fn: () => void) => void,
) {
  const socket = join(root, 'socket'), bin = join(root, 'bin')
  const tmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8', timeout: 2_000 }).stdout.trim()
  const run = (args: string[]) => spawnSync(tmux, ['-S', socket, '-f', '/dev/null', ...args], { env, timeout: 5_000 })
  cleanup(() => { run(['kill-server']) })
  await writeFile(join(bin, 'tmux'), `#!/bin/sh\nexec ${quote(tmux)} -S ${quote(socket)} -f /dev/null "$@"\n`, { mode: 0o755 })
  const agent = join(root, 'agent.sh')
  await writeFile(agent, [
    'stty -echo', 'printf "Waiting for a dependency.\\n"', 'turn=0',
    'while IFS= read -r line; do',
    '  turn=$((turn + 1))',
    '  printf "› %s\\nThe dependency is still down (turn %s).\\n" "$line" "$turn"',
    'done',
  ].join('\n'))
  const started = run(['new-session', '-d', '-s', pane, '-x', String(width), '-y', '24', `sh ${quote(agent)}`])
  expect(started.stderr.toString(), 'isolated tmux server').toBe('')
  expect(started.status).toBe(0)
  return tmuxControl(hostShell(env), {
    name: 'local-test', reach: { kind: 'local' }, os: 'linux', reserveMiB: 0, agentNeedMiB: 1, maxAgents: 1, graceMinutes: 15,
  }, 'trial')
}

it('starts a follow-up row with prFollowUp from the queue file', async ({ onTestFinished }) => {
  const trial = await daemonFixture(onTestFinished)
  expect(trial.current().state.running.map(({ task }) => [task.id, task.prFollowUp])).toEqual([[ROW, true]])
})

it('keeps the first ask when a reopened daemon sees the idle reply', async ({ onTestFinished }) => {
  const trial = await daemonFixture(onTestFinished)
  for (let second = 0; second <= 12; second += 3) await trial.tick(second)
  expect(trial.messages.map(({ prompt }) => prompt)).toEqual(['status-check'])
  await trial.restart()
  await trial.tick(15)
  trial.paint(`› ${asks[0]}\nStill waiting.`)
  for (let second = 18; second <= 300; second += 3) await trial.tick(second)
  expect(trial.messages.map(({ prompt }) => prompt)).toEqual(['status-check', 'approach-change', 'owner notice'])
})

it('retries known owner notice failures over a restart and stops after delivery', async ({ onTestFinished }) => {
  const trial = await daemonFixture(onTestFinished)
  trial.refuseNotices(2)
  for (let second = 0; second <= 300; second += 3) {
    await trial.tick(second)
    if (trial.messages.some(({ prompt, delivered }) => prompt === 'owner notice' && !delivered)) break
  }
  const notices = () => trial.messages.filter(({ prompt }) => prompt === 'owner notice')
  expect(notices().map(({ delivered }) => delivered)).toEqual([false])
  const first = notices()[0]!.at
  await trial.restart()
  for (let second = first + 3; second <= first + 600; second += 3) await trial.tick(second)
  expect(notices().map(({ at, delivered }) => [at - first, delivered])).toEqual([[0, false], [60, false], [180, true]])
  await trial.restart()
  await trial.tick(first + 3_600)
  expect(notices()).toHaveLength(3)
  const events = await trial.current().log.events()
  const stuck = events.find(event => event.kind === 'task.stuck')
  expect(stuck).toBeDefined()
  expect(events.filter(event => event.kind === 'prompt.sent' && event.prompt === 'agent-blocked'))
    .toEqual([expect.objectContaining({ causedBy: stuck!.id })])
})

async function longNight(trial: Awaited<ReturnType<typeof daemonFixture>>, host: string) {
  trial.refuseNotices(2)
  for (let second = 0; second < 600; second += 3) await trial.tick(second)
  for (let second = 600; second <= 8 * 3_600; second += 60) {
    await trial.tick(second)
    if (second % 3_600 === 0) await trial.restart()
  }
  const events = await trial.current().log.events()
  const prompts = events.flatMap(event => event.kind === 'prompt.sent' || event.kind === 'prompt.undelivered'
    ? [{ host, after: new Date(event.at - START).toISOString().slice(11, 19), prompt: event.prompt, result: event.kind === 'prompt.sent' ? 'sent' : 'undelivered' }]
    : [])
  for (const { host, after, prompt, result } of prompts) console.log(`| ${host} | ${after} | ${prompt} | ${result} |`)
  expect(trial.messages.map(({ prompt, delivered }) => [prompt, delivered])).toEqual([
    ['status-check', true], ['approach-change', true], ['owner notice', false], ['owner notice', false], ['owner notice', true],
  ])
}

it('limits asks through eight hours of hourly restarts with Herdr status', async ({ onTestFinished }) => {
  await longNight(await daemonFixture(onTestFinished), 'Herdr status fixture')
})

it.skipIf(!tmuxAvailable).each([60, 100])('limits asks through eight hours of hourly restarts in tmux at %i columns', async (width) => {
  await longNight(await daemonFixture(onTestFinished, width), `tmux ${width} columns`)
})
