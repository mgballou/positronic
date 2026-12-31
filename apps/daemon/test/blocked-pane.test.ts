import { execFileSync, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { expect, it, onTestFinished, vi } from 'vitest'

import { QUEUE_FILE_SOURCE, absPath, dollars, instant, mins, paneId, taskId } from '../../../packages/deciding/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { startAndObserveTask } from '../src/supervise.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { costPerPoint, percent, zone } from '../../../packages/deciding/src/primitives.js'

const row = taskId('sample-row')
const pane = paneId('pane-sample')
const daemonEntry = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const fullWait = process.env['TEST_BLOCKED_PANE_REAL_WAIT'] === '1'

const dialogs = {
  agy: 'Permission required\nCommand: ls sample\nAllow once?',
  claude: '│ Bash command │\n│              │\n│   ls sample  │\n│   List files │\n│ Do you want to proceed? │\n│ 1. Yes       │',
  codex: 'Would you like to run the following command?\n\n  $ ls sample\n\n  Allow once?',
}

function writeHerdrStub(bin: string): Promise<void> {
  return writeFile(join(bin, 'herdr'), [
    '#!/bin/sh',
    'if [ "$1" = --session ]; then shift 2; fi',
    'case "$1 $2 $3" in',
    '\'pane list \') printf \'%s\\n\' \'{"result":{"panes":[{"pane_id":"pane-sample"}]}}\' ;;',
    '\'pane read pane-sample\') test -s "$BLOCKED_FIXTURE/screen" && cat "$BLOCKED_FIXTURE/screen" ;;',
    '\'agent get sample-row\') printf \'{"result":{"agent":{"agent_status":"%s","pane_id":"pane-sample"}}}\\n\' "$(cat "$BLOCKED_FIXTURE/status")" ;;',
    '\'agent get sample-instance\') printf \'%s\\n\' \'{"result":{"agent":{"agent_status":"idle"}}}\' ;;',
    '\'agent prompt sample-instance\') printf \'%s\\n\' "$4" >> "$BLOCKED_FIXTURE/reports" ;;',
    '\'agent send-keys sample-row\'|\'agent prompt sample-row\'|\'pane close pane-sample\'|\'workspace close \'*) printf \'%s\\n\' "$*" >> "$BLOCKED_FIXTURE/actions" ;;',
    '*) printf \'%s\\n\' \'{"result":{"agents":[]}}\' ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 })
}

async function fixture(
  cleanup: (callback: () => Promise<void>) => void,
  runner: 'agy' | 'claude' | 'codex',
  startup?: 'before' | 'after',
) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-blocked-pane-'))
  const home = join(root, 'home'), folder = join(root, 'instance'), bin = join(root, 'bin')
  const env = {
    HOME: home, PATH: [bin, process.env['PATH']].join(':'), TMPDIR: tmpdir(), BLOCKED_FIXTURE: root,
    XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'),
  }
  cleanup(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })
  await Promise.all([home, folder, bin, ...Object.entries(env).filter(([key]) => key.startsWith('XDG_')).map(([, path]) => path)]
    .map(path => mkdir(path)))
  vi.stubEnv('XDG_STATE_HOME', env.XDG_STATE_HOME)
  await Promise.all(['agy', 'claude', 'codex', 'gh', 'systemctl'].map(tool =>
    writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })))
  await writeHerdrStub(bin)
  const answers = ['sample-instance', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true })
  await writeConfig(config)
  const args = ['--config', folder, '--lane', 'night', '--run', 'sample-run']
  const start = Date.now() - (fullWait ? 0 : mins(5))
  let now = start
  const open = () => boot(args, env, {
    now: () => now,
    herdrRun: (_program, argv) => {
      const output = execFileSync(join(bin, 'herdr'), argv, { env, encoding: 'utf8', timeout: 5000 })
      if (startup === 'after' && argv.slice(2, 5).join(' ') === 'agent prompt sample-row') {
        writeFileSync(join(root, 'status'), 'blocked')
        writeFileSync(join(root, 'screen'), dialogs[runner])
      }
      return output
    },
    ...(startup === undefined ? {} : {
      probeHarness: async () => undefined,
      taskAdapters: { [runner]: {
        start: async () => { now = start + 2_000; return { runner: pane } },
        readiness: () => ({ kind: 'ready' as const }),
        usage: () => null,
      } },
    }),
  })
  let session = await open()
  cleanup(async () => { await session.close() })
  const at = instant(start)
  const cause = { origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null } as const
  await session.log.append({
    ...cause, at, kind: 'queue.edited', outcome: { kind: 'applied' },
    edit: {
      kind: 'add', origin: { kind: 'human', via: 'cli' },
      task: { id: row, cwd: absPath(folder), brief: 'Work on the sample.', lock: null, budget: dollars(1), minutes: mins(60), agent: { kind: runner, pool: runner } },
    },
  })
  if (startup === undefined) await session.log.append({ ...cause, at, kind: 'task.adopted', task: row, pane })
  const status = (value: string) => writeFile(join(root, 'status'), value)
  const screen = (value: string) => writeFile(join(root, 'screen'), value)
  const output = async (name: string) => readFile(join(root, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  await status(startup === 'after' ? 'idle' : 'blocked')
  return {
    args, env, status, screen, output, events: () => session.log.events(),
    showCommand: (command: string) => screen(dialogs[runner].replace('ls sample', command)),
    dispatch: async () => session.dispatch(await session.nextDecision()),
    close: async () => session.close(),
    restart: async () => { await session.close(); session = await open() },
    tick: async (ms: number) => {
      now = start + ms
      await session.observeTasks()
    },
  }
}

it.each(['agy', 'claude', 'codex'] as const)('reports the %s permission wait once at five minutes across restarts', async (runner) => {
  const fx = await fixture(onTestFinished, runner)
  await fx.screen('')
  await fx.tick(0)
  await fx.showCommand('ls first')
  await fx.tick(mins(1))
  await fx.showCommand('ls sample')
  await fx.tick(mins(2))
  await fx.screen('')
  await fx.tick(mins(3))
  await fx.restart()
  await fx.tick(299_000)
  expect(await fx.output('reports')).toBe('')
  await fx.tick(300_000)
  expect(await fx.output('reports')).toMatch(/pane-sample.*5 minutes[\s\S]*ls sample/)
  await fx.restart()
  await fx.tick(mins(10))
  expect((await fx.output('reports')).match(/pane-sample/g)).toHaveLength(1)
  await fx.status('working')
  await fx.screen('')
  await fx.tick(601_000)
  await fx.status('blocked')
  await fx.tick(mins(11))
  await fx.showCommand('ls discarded')
  await fx.tick(mins(12))
  await fx.status('working')
  await fx.screen('')
  await fx.tick(mins(13))

  await fx.status('blocked')
  await fx.tick(mins(14))
  await fx.tick(mins(19) - 1_000)
  expect((await fx.output('reports')).match(/pane-sample/g)).toHaveLength(1)
  await fx.tick(mins(19))
  const reports = await fx.output('reports')
  expect(reports.match(/pane-sample/g)).toHaveLength(2)
  expect(reports.match(/Command: .*/g)).toEqual(['Command: ls sample'])
  expect(await fx.output('actions')).toBe('')
}, 30_000)

it.each(['before', 'after'] as const)('keeps the block observed %s the brief across a restart before the next tick', async (startup) => {
  const fx = await fixture(onTestFinished, 'claude', startup)
  if (startup === 'before') await fx.showCommand('ls sample')
  else await fx.screen('Ready for input')
  expect(await fx.dispatch()).toBe('dispatched')
  const events = await fx.events()
  const started = events.find(event => event.kind === 'task.started')
  expect(started).toBeDefined()
  const actions = await fx.output('actions')
  if (startup === 'before') expect(actions).toBe('')
  else expect(actions.match(/^(?:agent .* sample-row|pane close|workspace close) /gm)).toEqual(['agent prompt sample-row '])
  expect(events.filter(event => event.kind === 'task.pane_wait')).toMatchObject([{
    at: started!.at + 2_000, rowSince: started!.at, wait: 'blocked', command: 'ls sample',
  }])

  await fx.screen('')
  await fx.restart()
  await fx.tick(3_000)
  await fx.tick(2_000 + mins(5) - 1_000)
  expect(await fx.output('reports')).toBe('')
  await fx.tick(2_000 + mins(5))
  expect(await fx.output('reports')).toMatch(/pane-sample.*5 minutes[\s\S]*ls sample/)
  expect(await fx.output('actions')).toBe(actions)
}, 30_000)

function startDaemon(fx: Awaited<ReturnType<typeof fixture>>) {
  const child = spawn(process.execPath, ['--import', 'tsx', daemonEntry, ...fx.args], { env: fx.env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  let spawnError: Error | undefined
  child.once('error', error => { spawnError = error })
  const stopped = new Promise<void>(resolve => { child.once('close', () => resolve()) })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  return {
    checkRunning() {
      if (spawnError) throw spawnError
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(stderr || 'Daemon exited during the wait')
    },
    async stop() {
      child.kill('SIGTERM')
      await stopped
    },
  }
}

it('reports a command read before a spawned daemon restarts with an unreadable pane', async ({ onTestFinished }) => {
  const fx = await fixture(onTestFinished, 'agy')
  await fx.screen('')
  if (!fullWait) {
    // Seed the observations quickly in CI. The wall-clock run starts both daemons below.
    await fx.tick(0)
    await fx.showCommand('ls sample')
    await fx.tick(mins(2))
    await fx.screen('')
  }
  await fx.close()

  let daemon = startDaemon(fx)
  try {
    if (fullWait) {
      const waitStart = async () => {
        daemon.checkRunning()
        const events = await fx.events()
        return events.find(event => event.kind === 'task.pane_wait' && event.wait === 'blocked')?.at
      }
      await expect.poll(waitStart, { timeout: 15_000, interval: 200 }).toBeDefined()
      const started = (await waitStart())!
      await sleep(Math.max(0, started + mins(2) - Date.now()))
      await fx.showCommand('ls sample')
      await sleep(Math.max(0, started + mins(3) - Date.now()))
      await fx.screen('')
      expect(await fx.output('reports')).toBe('')
      await daemon.stop()
      daemon = startDaemon(fx)
    }

    await expect.poll(async () => {
      daemon.checkRunning()
      return fx.output('reports')
    }, { timeout: fullWait ? 140_000 : 10_000, interval: fullWait ? 1000 : 200 }).toMatch(/pane-sample.*5 minutes[\s\S]*ls sample/)
    expect(await fx.output('actions')).toBe('')
  } finally {
    await daemon.stop()
  }
}, fullWait ? 340_000 : 30_000)

it('leaves an already blocked startup pane open and sends it no brief', async () => {
  const sendPrompt = vi.fn(async () => undefined)
  const cleanupTask = vi.fn(async () => undefined)
  await startAndObserveTask({
    task: { id: row, cwd: absPath('/tmp/sample-task'), brief: 'Work on the sample.', lock: null, budget: dollars(1), minutes: mins(60) },
    state: EMPTY_RUN_STATE({
      rate: costPerPoint(1), ceiling: percent(50), zone: zone('UTC'), deadline: null,
      concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
    }),
    chosen: { kind: 'codex' }, adapter: {
      start: async () => ({ runner: pane }), readiness: () => ({ kind: 'ready' }), usage: () => null,
    },
    now: instant(100), append: async () => undefined, sendPrompt, cleanupTask,
    observePane: async () => ({ kind: 'open', screen: '', blocked: { command: null } }),
  })
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(cleanupTask).not.toHaveBeenCalled()
})
