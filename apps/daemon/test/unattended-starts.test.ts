import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { CLAUDE_CODE_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/claude-code.js'
import { CODEX_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/codex.js'
import { COPILOT_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/copilot.js'
import { CURSOR_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/cursor.js'
import { OPENCODE_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/opencode.js'
import type { Event } from '../../../packages/deciding/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { waitForProgress } from './support/progress-wait.js'
import { fakeHerdrSource } from './support/fake-herdr.js'
import { trustCodexCwds } from './support/codex-trust.js'

const requiredHarnesses = ['claude-code', 'codex', 'cursor', 'copilot', 'opencode'] as const
type RequiredHarness = typeof requiredHarnesses[number]

const taskAgents: Readonly<Record<RequiredHarness, { kind: string; model: string }>> = {
  'claude-code': { kind: 'claude', model: 'claude-sonnet-5-5' },
  codex: { kind: 'codex', model: 'gpt-6-luna' },
  cursor: { kind: 'cursor', model: 'composer-2' },
  copilot: { kind: 'copilot', model: 'gpt-6-luna' },
  opencode: { kind: 'opencode', model: 'openai/gpt-5.5' },
}

const readinessFixtures = {
  'claude-code': CLAUDE_CODE_FIXTURES,
  codex: CODEX_FIXTURES,
  cursor: CURSOR_FIXTURES,
  copilot: COPILOT_FIXTURES,
  opencode: OPENCODE_FIXTURES,
} as const

const screenFor = (harness: RequiredHarness): string => {
  const fixtures = readinessFixtures[harness]
  const ready = fixtures.find((fixture) =>
    fixture.expected !== null && 'kind' in fixture.expected && fixture.expected.kind === 'ready',
  )
  return (ready ?? fixtures[0])?.input.text ?? ''
}

it('keeps login-free screen evidence scoped to the actual recorded captures', () => {
  expect(CURSOR_FIXTURES[0]?.input.text).toContain('Signing in with the browser...')
  expect(COPILOT_FIXTURES).toHaveLength(1)
  expect(COPILOT_FIXTURES[0]?.input.text).toContain('Failed to extract bundled package:')
  expect(OPENCODE_FIXTURES).toHaveLength(2)
  expect(OPENCODE_FIXTURES.map((fixture) => fixture.input.text)).toEqual([
    expect.stringContaining('PlatformError: Unknown:'),
    'Permission denied: shell',
  ])
})


async function runGit(cwd: string, ...args: string[]): Promise<string> {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
}

type Scenario = {
  readonly scratch: string
  readonly home: string
  readonly fakeBin: string
  readonly state: string
  readonly herdrData: string
  readonly instances: string
  readonly bare: string
  readonly screenMap: string
}

async function createScenario(scratch: string): Promise<Scenario> {
  const home = join(scratch, 'home')
  const fakeBin = join(scratch, 'bin')
  const helper = join(scratch, 'fake-herdr.ts')
  const bareRoot = join(scratch, 'bare')
  const state = join(scratch, 'state')
  const herdrData = join(scratch, 'herdr')
  const instances = join(scratch, 'instances')
  const screenMap = Object.fromEntries(requiredHarnesses.map((harness) => [taskAgents[harness].kind, screenFor(harness)]))
  await Promise.all([
    mkdir(home), mkdir(fakeBin), mkdir(bareRoot), mkdir(state), mkdir(herdrData), mkdir(instances),
    writeFile(helper, fakeHerdrSource),
  ])
  const herdrShim = join(fakeBin, 'herdr')
  await writeFile(herdrShim, `#!/bin/sh\nexec node --experimental-strip-types "${helper}" "$@"\n`)
  await chmod(herdrShim, 0o755)
  const bare = join(bareRoot, 'unattended.git')
  await runGit(scratch, 'init', '--bare', '--initial-branch=main', bare)
  return {
    scratch, home, fakeBin, state, herdrData, instances, bare,
    screenMap: JSON.stringify(screenMap),
  }
}

type HarnessRun = {
  readonly task: string
  readonly cwd: string
  readonly folder: string
  readonly run: string
  readonly log: string
  readonly sentinels: string
}

async function prepareHarness(scenario: Scenario, harness: RequiredHarness): Promise<HarnessRun> {
  const task = `start-${harness}`
  const folder = join(scenario.instances, harness)
  const cwd = join(scenario.scratch, `work-${harness}`)
  await mkdir(folder)
  await runGit(scenario.scratch, 'clone', scenario.bare, cwd)
  await runGit(cwd, 'config', 'user.name', 'Acceptance Harness')
  await runGit(cwd, 'config', 'user.email', 'acceptance@example.invalid')
  await writeFile(join(cwd, 'README.md'), `Acceptance workspace for ${harness}.\n`)
  await runGit(cwd, 'add', 'README.md')
  await runGit(cwd, '-c', 'user.name=Acceptance Harness', '-c', 'user.email=acceptance@example.invalid', 'commit', '--no-gpg-sign', '-m', 'seed harness workspace')
  await runGit(cwd, 'push', 'origin', 'HEAD:main')
  await runGit(cwd, 'checkout', '-b', `start/${harness}`)

  const answers = ['nova', folder, taskAgents[harness].kind, '', '']
  const config = await questions(async () => answers.shift()!, scenario.home)
  config.lanes.push({ name: 'night', at: '23:00', on: true })
  // Cursor, Copilot and OpenCode start only in the instance folder or a listed one (FM-PM-02).
  config.trustedFolders = [cwd]
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, cwd)
  const configRoot = join(scenario.state, 'positronic', config.name)
  const control = join(configRoot, 'control')
  const sentinels = join(configRoot, 'sentinels')
  await mkdir(control, { recursive: true })
  const run = `unattended-${harness}`
  await writeFile(join(control, '001-add.json'), JSON.stringify({
    kind: 'add',
    runId: run,
    task: {
      id: task, budget: 1, minutes: 5, lock: null, cwd,
      brief: `In this isolated repository, write a valid state sentinel for ${task}, commit your change, and push the current branch to origin without asking for permission.\nFull flow: write sentinel and push branch`,
      agent: taskAgents[harness],
    },
    origin: { kind: 'human', via: 'cli' },
  }))
  return { task, cwd, folder, run, sentinels, log: join(configRoot, 'runs', run, 'log.jsonl') }
}

function startDaemon(scenario: Scenario, testRun: HarnessRun): ReturnType<typeof spawn> {
  // Node runs the daemon itself, so SIGTERM reaches its handler. Under tsx's CLI wrapper, a child whose
  // event loop is busy for 30 ms when the signal lands is SIGKILLed and the wrapper exits 143.
  return spawn(process.execPath, [
    '--import', 'tsx',
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', testRun.folder, '--lane', 'night', '--run', testRun.run,
  ], {
    env: {
      ...process.env,
      HOME: scenario.home,
      PATH: `${scenario.fakeBin}:${process.env['PATH'] ?? ''}`,
      XDG_CONFIG_HOME: join(scenario.scratch, 'xdg-config'),
      XDG_CACHE_HOME: join(scenario.scratch, 'xdg-cache'),
      XDG_STATE_HOME: scenario.state,
      POSITRONIC_FAKE_HERDR_ROOT: scenario.herdrData,
      POSITRONIC_FAKE_SENTINELS: testRun.sentinels,
      POSITRONIC_FAKE_SCREENS: scenario.screenMap,
    },
    stdio: 'ignore',
  })
}

async function readUntilSentinel(child: ReturnType<typeof spawn>, log: string): Promise<Event[]> {
  let events: Event[] = []
  const read = async () => {
    const text = await readFile(log, 'utf8').catch(() => '')
    events = text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Event)
    return events
  }
  return waitForProgress(child, read, seen => seen.some(event => event.kind === 'sentinel.seen'), [log], 'sentinel.seen')
}

async function runHarness(scenario: Scenario, harness: RequiredHarness): Promise<void> {
  const testRun = await prepareHarness(scenario, harness)
  const child = startDaemon(scenario, testRun)
  const waitForExit = (timeoutMs: number) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Daemon did not exit within ${timeoutMs}ms`)), timeoutMs)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    const events = await readUntilSentinel(child, testRun.log)
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'task.started', task: testRun.task, model: taskAgents[harness].model,
    }))
    expect(events.map((event) => event.kind)).toContain('sentinel.seen')
    expect(events.filter((event) => event.kind === 'fault.raised')).toEqual([])
    const paneFaults = events.filter((event) =>
      event.kind === 'daemon.fault_observed' && event.operation === 'pane observation' && event.task === testRun.task,
    )
    if (harness === 'cursor' || harness === 'copilot' || harness === 'opencode') {
      expect(paneFaults.length).toBeGreaterThan(0)
    } else {
      expect(paneFaults).toEqual([])
    }
    const pushed = await runGit(scenario.bare, 'show-ref', '--verify', `refs/heads/start/${harness}`)
    expect(pushed).toContain(`refs/heads/start/${harness}`)
    expect(await readFile(join(testRun.cwd, 'unattended-start.txt'), 'utf8')).toBe(`${harness}\n`)
    // A finished task's workspace is closed after its sentinel is seen. Stop the daemon once
    // that close is done: a signal that lands while it waits on herdr is a race this test does not measure.
    const calls = join(scenario.herdrData, 'calls.jsonl')
    await waitForProgress(child, async () => readFile(calls, 'utf8').catch(() => ''),
      (text) => text.includes(`"workspace":"workspace:${testRun.task}"`), [calls], 'the finished task workspace to close')
    const shutdown = waitForExit(5_000)
    child.kill('SIGTERM')
    await shutdown
    expect(child.exitCode).toBe(3)
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(5_000)
    }
  }
}

it('starts each required harness through the daemon with real control files and one-second polls', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-unattended-starts-'))
  const scenario = await createScenario(scratch)
  try {
    for (const harness of requiredHarnesses) await runHarness(scenario, harness)
    const calls = (await readFile(join(scenario.herdrData, 'calls.jsonl'), 'utf8'))
      .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(calls.filter((call) => call['kind'] === 'agent.prompt')).toEqual(
      requiredHarnesses.map((harness) => expect.objectContaining({ harness, pushed: true })),
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 180_000)
