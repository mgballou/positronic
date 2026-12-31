import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
const daemon = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const fullWait = process.env['TEST_BLOCKED_PANE_REAL_WAIT'] === '1'

async function fixture(cleanup: (callback: () => Promise<void>) => void, runner: 'agy' | 'claude' | 'codex') {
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
  await writeFile(join(bin, 'herdr'), [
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
  const answers = ['sample-instance', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true })
  await writeConfig(config)
  const args = ['--config', folder, '--lane', 'night', '--run', 'sample-run']
  const start = Date.now() - (fullWait ? 0 : mins(5))
  let now = start
  const open = () => boot(args, env, {
    now: () => now,
    herdrRun: (_program, argv) => execFileSync(join(bin, 'herdr'), argv, { env, encoding: 'utf8', timeout: 5000 }),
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
  await session.log.append({ ...cause, at, kind: 'task.adopted', task: row, pane })
  const status = (value: string) => writeFile(join(root, 'status'), value)
  const screen = (value: string) => writeFile(join(root, 'screen'), value)
  const output = async (name: string) => readFile(join(root, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  await status('blocked')
  const dialogs = {
    agy: 'Permission required\nCommand: ls sample\nAllow once?',
    claude: '│ Bash command │\n│              │\n│   ls sample  │\n│   List files │\n│ Do you want to proceed? │\n│ 1. Yes       │',
    codex: 'Would you like to run the following command?\n\n  $ ls sample\n\n  Allow once?',
  }
  await screen(dialogs[runner])
  return {
    args, env, status, screen, output, close: async () => session.close(),
    restart: async () => { await session.close(); session = await open() },
    tick: async (ms: number) => {
      now = start + ms
      await session.observeTasks()
    },
  }
}

it.each(['agy', 'claude', 'codex'] as const)('reports the %s permission wait once at five minutes across restarts', async (runner) => {
  const fx = await fixture(onTestFinished, runner)
  await fx.tick(0)
  await fx.tick(299_000)
  expect(await fx.output('reports')).toBe('')
  await fx.restart()
  await fx.tick(300_000)
  expect(await fx.output('reports')).toMatch(/pane-sample.*5 minutes[\s\S]*ls sample/)
  await fx.restart()
  await fx.tick(301_000)
  expect((await fx.output('reports')).match(/pane-sample/g)).toHaveLength(1)
  await fx.status('working')
  await fx.screen('')
  await fx.tick(302_000)
  await fx.status('blocked')
  await fx.screen('Waiting for permission')
  await fx.tick(303_000)
  await fx.tick(602_000)
  expect((await fx.output('reports')).match(/pane-sample/g)).toHaveLength(1)
  await fx.tick(603_000)
  const reports = await fx.output('reports')
  expect(reports.match(/pane-sample/g)).toHaveLength(2)
  expect(reports.match(/ls sample/g)).toHaveLength(1)
  expect(await fx.output('actions')).toBe('')
}, 30_000)

it('reports an unreadable blocked pane from the spawned daemon', async ({ onTestFinished }) => {
  const fx = await fixture(onTestFinished, 'agy')
  // The default run seeds the wait through the observer. The optional wall-clock run starts it in the child.
  await fx.screen('')
  if (!fullWait) await fx.tick(0)
  await fx.close()
  const child = spawn(process.execPath, ['--import', 'tsx', daemon, ...fx.args], { env: fx.env, stdio: ['ignore', 'ignore', 'pipe'] })
  const stopped = new Promise<void>(resolve => { child.once('close', () => resolve()) })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  try {
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(stderr || 'Daemon exited before delivering the report')
      return fx.output('reports')
    }, { timeout: fullWait ? 325_000 : 10_000, interval: fullWait ? 1000 : 200 }).toMatch(/pane-sample.*5 minutes/)
    expect(await fx.output('actions')).toBe('')
  } finally {
    child.kill('SIGTERM')
    await stopped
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
