import { execFile, execFileSync, spawn } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { CODEX_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/codex.js'
import { trustCodexCwds } from '../../daemon/test/support/codex-trust.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt-night', import.meta.url))
const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const daemon = fileURLToPath(new URL('../../daemon/src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url))
const exec = promisify(execFile)

const fakeHerdrSource = String.raw`import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const args = process.argv.slice(2)
const command = args[0] === '--session' ? args.slice(2) : args
const root = process.env['POSITRONIC_FAKE_HERDR_ROOT']
if (root === undefined) throw new Error('fake Herdr root is missing')
const mapPath = join(root, 'workspaces.json')
const map = await readFile(mapPath, 'utf8').then((text) => JSON.parse(text) as {
  workspaces: Record<string, string>
  harnesses: Record<string, string>
}).catch(() => ({ workspaces: {}, harnesses: {} }))
const record = async (value: unknown) => appendFile(join(root, 'calls.jsonl'), JSON.stringify(value) + '\n')
const valueAfter = (name: string): string => {
  const index = command.indexOf(name)
  const value = command[index + 1]
  if (index < 0 || value === undefined) throw new Error('missing ' + name)
  return value
}
const json = (value: unknown) => process.stdout.write(JSON.stringify(value))

if (command[0] === 'workspace' && command[1] === 'create') {
  const name = valueAfter('--label')
  const cwd = valueAfter('--cwd')
  const pane = 'fake:' + name
  map.workspaces[name] = cwd
  await writeFile(mapPath, JSON.stringify(map))
  await record({ kind: 'workspace.create', name, cwd, pane })
  json({ result: { root_pane: { pane_id: pane }, workspace: { workspace_id: 'workspace:' + name } } })
} else if (command[0] === 'agent' && command[1] === 'start') {
  const name = command[2]
  if (name === undefined) throw new Error('missing agent name')
  const harness = valueAfter('--kind')
  map.harnesses[name] = harness
  await writeFile(mapPath, JSON.stringify(map))
  await record({ kind: 'agent.start', name, harness })
  json({ result: { started: true } })
} else if (command[0] === 'agent' && command[1] === 'prompt') {
  const name = command[2]
  if (name === undefined) throw new Error('missing agent name')
  const cwd = map.workspaces[name]
  if (cwd !== undefined && name === process.env['POSITRONIC_FAKE_TASK']) {
    const sentinels = process.env['POSITRONIC_FAKE_SENTINELS']
    if (sentinels === undefined) throw new Error('fake sentinel root is missing')
    await mkdir(sentinels, { recursive: true })
    await writeFile(join(cwd, 'adopt-night-proof.txt'), 'Completed through the adopted Positronic daemon.\n')
    await writeFile(join(sentinels, name + '.json'), JSON.stringify({
      task: name,
      finished_at: new Date().toISOString(),
      elapsed_minutes: 1,
      status: 'done',
      outcome: 'Completed and pushed the adopted-instance night task.',
      next: null,
      checks: [
        { kind: 'self-check', name: 'verify committed artifact', result: 'passed', evidence: 'The file is present and its commit is on the remote branch.' },
        { kind: 'full-flow', name: 'commit and push the produced file', result: 'passed', evidence: 'The test observes the new commit on the bare remote.' },
      ],
      produced: [{ kind: 'finding', title: 'Night proof', path: 'adopt-night-proof.txt', lead: 'Completed by the fake harness.' }],
    }) + '\n')
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Fake Harness', '-c', 'user.email=fake@example.invalid', 'add', 'adopt-night-proof.txt'], { stdio: 'ignore' })
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Fake Harness', '-c', 'user.email=fake@example.invalid', 'commit', '--no-gpg-sign', '-m', 'complete adopted night task'], { stdio: 'ignore' })
    execFileSync('git', ['-C', cwd, 'push', 'origin', 'HEAD'], { stdio: 'ignore', timeout: 30_000 })
    await record({ kind: 'agent.prompt', name, harness: map.harnesses[name], pushed: true })
  } else {
    await record({ kind: 'agent.prompt', name, harness: map.harnesses[name], pushed: false })
  }
  json({ result: { accepted: true } })
} else if (command[0] === 'pane' && command[1] === 'list') {
  const panes = Object.keys(map.workspaces).map((name) => ({ pane_id: 'fake:' + name }))
  json({ result: { panes } })
} else if (command[0] === 'pane' && command[1] === 'read') {
  const pane = command[2]
  if (pane === undefined) throw new Error('missing pane id')
  json({ result: { text: process.env['POSITRONIC_FAKE_SCREEN'] ?? '' } })
} else {
  await record({ kind: 'unsupported', command })
  throw new Error('unsupported fake Herdr command: ' + command.join(' '))
}
`

type Event = { readonly kind: string; readonly [key: string]: unknown }

type NightScenario = {
  readonly scratch: string
  readonly home: string
  readonly state: string
  readonly xdgConfig: string
  readonly xdgCache: string
  readonly fakeBin: string
  readonly herdrData: string
  readonly instance: string
  readonly backup: string
  readonly task: string
  readonly taskRepo: { readonly cwd: string; readonly remote: string }
  readonly instanceState: string
  readonly sentinelPath: string
  readonly ready: string
  readonly oldEngineLog: string
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
}

async function seedTaskRepository(scratch: string): Promise<{ cwd: string; remote: string }> {
  const remote = join(scratch, 'task.git')
  const cwd = join(scratch, 'task')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore', timeout: 30_000 })
  execFileSync('git', ['clone', remote, cwd], { stdio: 'ignore', timeout: 30_000 })
  await writeFile(join(cwd, 'README.md'), 'Isolated adoption-night task repository.\n')
  await git(cwd, '-c', 'user.name=Acceptance Harness', '-c', 'user.email=acceptance@example.invalid', 'add', 'README.md')
  await git(cwd, '-c', 'user.name=Acceptance Harness', '-c', 'user.email=acceptance@example.invalid', 'commit', '--no-gpg-sign', '-m', 'seed night task repository')
  await git(cwd, 'push', 'origin', 'HEAD:main')
  await git(cwd, 'checkout', '-b', 'night/adopted')
  return { cwd, remote }
}

async function installHerdrStub(scratch: string, fakeBin: string): Promise<void> {
  const fakeHerdr = join(scratch, 'fake-herdr.ts')
  const herdrShim = join(fakeBin, 'herdr')
  await writeFile(herdrShim, `#!/bin/sh\nexec "${process.execPath}" "${tsx}" "${fakeHerdr}" "$@"\n`)
  await chmod(herdrShim, 0o755)
}

/**
 * A stand-in for the old engine's `assistant-core` executable on PATH. It refuses, and records each call. The
 * log exists from the start, so a missing, unreadable or malformed log is itself a failure. This detects calls
 * to that one executable only; it does not show that every old-engine entry path (a scheduler job, a direct
 * script) is disabled.
 */
async function installOldEngineStub(scratch: string, fakeBin: string): Promise<string> {
  const oldEngineLog = join(scratch, 'old-engine-calls.jsonl')
  const oldEngineScript = join(scratch, 'fake-assistant-core.mjs')
  await writeFile(oldEngineLog, '')
  await writeFile(
    oldEngineScript,
    `import { appendFileSync } from 'node:fs'\n` +
      `appendFileSync(process.env['POSITRONIC_OLD_ENGINE_LOG'], JSON.stringify({ command: process.argv.slice(2), at: new Date().toISOString() }) + '\\n')\n` +
      `process.stderr.write('old engine is disabled on this instance\\n')\n` +
      `process.exit(1)\n`,
  )
  const shim = join(fakeBin, 'assistant-core')
  await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${oldEngineScript}" "$@"\n`)
  await chmod(shim, 0o755)
  return oldEngineLog
}

async function prepareNight(scratch: string): Promise<NightScenario> {
  const home = join(scratch, 'home')
  const state = join(scratch, 'state')
  const xdgConfig = join(scratch, 'xdg-config')
  const xdgCache = join(scratch, 'xdg-cache')
  const fakeBin = join(scratch, 'bin')
  const herdrData = join(scratch, 'herdr')
  const instance = join(scratch, 'instance')
  const backup = join(scratch, 'backup')
  const task = 'sample-task'
  const taskRepo = await seedTaskRepository(scratch)
  const instanceState = join(state, 'positronic', 'sample')
  const ready = CODEX_FIXTURES.find((item) =>
    item.expected !== null && 'kind' in item.expected && item.expected.kind === 'ready',
  )?.input.text ?? ''
  await Promise.all([home, state, xdgConfig, xdgCache, fakeBin, herdrData].map((path) => mkdir(path, { recursive: true })))
  await cp(fixture, instance, { recursive: true })
  await cp(fixture, backup, { recursive: true })
  await writeFile(join(scratch, 'package.json'), '{"type":"module"}\n')
  await writeFile(join(scratch, 'fake-herdr.ts'), fakeHerdrSource)
  await configureAdoptionFixture(instance, backup, home, taskRepo.cwd)
  await installHerdrStub(scratch, fakeBin)
  const oldEngineLog = await installOldEngineStub(scratch, fakeBin)
  return {
    scratch, home, state, xdgConfig, xdgCache, fakeBin, herdrData, instance, backup,
    task, taskRepo, instanceState,
    sentinelPath: join(instanceState, 'sentinels', `${task}.json`), ready, oldEngineLog,
  }
}

async function configureAdoptionFixture(instance: string, backup: string, home: string, taskCwd: string): Promise<void> {
  const configPath = join(instance, 'positronic.config.json')
  const config = JSON.parse(await readFile(configPath, 'utf8')) as {
    folder: string
    lanes: Array<{ name: string; at: string; until: string; on: boolean }>
    scope: { repos: string[]; recall: string; vault: string }
    roots: Record<string, string>
  }
  config.folder = instance
  // The daemon holds a Codex row until `$HOME/.codex/config.toml` trusts its cwd.
  config.roots = { ...config.roots, codex: join(instance, 'codex-root') }
  await trustCodexCwds(join(home, '.codex'), taskCwd)
  config.scope.repos = [taskCwd]
  config.scope.recall = join(instance, 'recall')
  config.scope.vault = join(instance, 'vault')
  config.lanes = [{ name: 'night', at: '23:00', until: '08:00', on: true }]
  const configText = `${JSON.stringify(config, null, 2)}\n`
  await writeFile(configPath, configText)
  await writeFile(join(backup, 'positronic.config.json'), configText)

  const queuePath = join(instance, 'queue.json')
  const queue = JSON.parse(await readFile(queuePath, 'utf8')) as { rows: Array<{ cwd?: string }> }
  const first = queue.rows[0]
  if (first === undefined) throw new Error('adoption fixture has no queue row')
  first.cwd = taskCwd
  const queueText = `${JSON.stringify(queue, null, 2)}\n`
  await writeFile(queuePath, queueText)
  await writeFile(join(backup, 'queue.json'), queueText)

  // The night's row lives where a legacy instance keeps it, `queue/night/`, which the daemon's adopted-queue
  // loader reads each tick. Nothing is added through the control folder.
  const nightRows = `${JSON.stringify({ tasks: [{
    name: 'sample-task',
    brief: 'Write adopt-night-proof.txt, commit it, push the current branch, and report the result in a sentinel.\nFull flow: commit and push the produced file',
    cwd: taskCwd,
    budget_minutes: 5,
    cost_budget: 1,
    agent: { kind: 'codex', model: 'gpt-6-luna' },
  }] }, null, 2)}\n`
  for (const root of [instance, backup]) {
    await mkdir(join(root, 'queue', 'night'), { recursive: true })
    await writeFile(join(root, 'queue', 'night', 'tasks.json'), nightRows)
  }
}

async function adoptInstance(scenario: NightScenario): Promise<void> {
  const adopted = await exec(process.execPath, [tsx, cli, 'init', '--adopt', scenario.instance, '--backup', scenario.backup], {
    env: {
      ...process.env,
      HOME: scenario.home,
      XDG_CONFIG_HOME: scenario.xdgConfig,
      XDG_CACHE_HOME: scenario.xdgCache,
      XDG_STATE_HOME: scenario.state,
      POSITRONIC_OLD_ENGINE_LOG: scenario.oldEngineLog,
    },
    timeout: 30_000,
  })
  expect(adopted.stdout).toContain('found config: positronic.config.json')
  expect(adopted.stdout).toContain('found queue: queue.json')
  expect(adopted.stdout).toContain('found skills: skills')
  expect(adopted.stdout).toContain('found vault: vault')
  expect(adopted.stdout).toContain('found engine state: var')
  expect(adopted.stdout).toContain('missing release marker: .positronic-version')
  const releaseMarker = (await readFile(join(scenario.instance, '.positronic-version'), 'utf8')).trim()
  expect(releaseMarker).not.toBe('')
}

function startDaemon(scenario: NightScenario): ReturnType<typeof spawn> {
  // Node runs the daemon itself, so SIGTERM reaches its handler: tsx's CLI wrapper SIGKILLs a child that
  // does not report the signal within 30 ms and exits 143.
  return spawn(process.execPath, ['--import', 'tsx', daemon, '--config', scenario.instance, '--lane', 'night'], {
    env: {
      ...process.env,
      HOME: scenario.home,
      PATH: `${scenario.fakeBin}:${process.env['PATH'] ?? ''}`,
      XDG_CONFIG_HOME: scenario.xdgConfig,
      XDG_CACHE_HOME: scenario.xdgCache,
      XDG_STATE_HOME: scenario.state,
      POSITRONIC_FAKE_HERDR_ROOT: scenario.herdrData,
      POSITRONIC_FAKE_SENTINELS: join(scenario.instanceState, 'sentinels'),
      POSITRONIC_FAKE_SCREEN: scenario.ready,
      POSITRONIC_FAKE_TASK: scenario.task,
      POSITRONIC_OLD_ENGINE_LOG: scenario.oldEngineLog,
    },
    stdio: 'ignore',
  })
}

async function readThroughRecap(scenario: NightScenario, child: ReturnType<typeof spawn>): Promise<Event[]> {
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  // About 5 s on an idle machine; the shared Mac runner has run it six times slower and more.
  const deadline = Date.now() + 90_000
  let events: Event[] = []
  while (Date.now() < deadline && child.exitCode === null) {
    // The daemon boots with no --run (an unnamed boot, which a windowed lane's scheduled fire makes), so the run is named for its window: `<date>-night`.
    const runs = await readdir(join(scenario.instanceState, 'runs')).catch(() => [] as string[])
    const night = runs.filter((run) => /^\d{4}-\d{2}-\d{2}-night$/.test(run))
    expect(night.length).toBeLessThanOrEqual(1)
    const raw = night[0] === undefined ? '' : await readFile(join(scenario.instanceState, 'runs', night[0], 'log.jsonl'), 'utf8').catch(() => '')
    events = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Event)
    if (events.some((event) => event.kind === 'recap.published')) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return events
}

/** Throws on a recorded call, and on a log that is missing, unreadable or malformed: no evidence is not a pass. */
async function assertNoOldEngineFallback(scenario: NightScenario): Promise<void> {
  let calls: unknown[]
  try {
    calls = (await readFile(scenario.oldEngineLog, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown)
  } catch (error) {
    throw new Error(`old-engine evidence log is unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (calls.length > 0) throw new Error(`fallback call to the old engine occurred: ${JSON.stringify(calls)}`)
}

async function assertNightCompleted(scenario: NightScenario, events: readonly Event[]): Promise<void> {
  expect(events.map((event) => event.kind)).toContain('run.started')
  // The row reached the run from the adopted `queue/night/tasks.json`, not from a control file.
  expect(events).toContainEqual(expect.objectContaining({
    kind: 'queue.edited',
    origin: { kind: 'source', source: 'queue-file' },
    edit: expect.objectContaining({ kind: 'add', task: expect.objectContaining({ id: scenario.task }) }),
  }))
  expect(events.map((event) => event.kind), JSON.stringify(events)).toContain('task.started')
  expect(events.map((event) => event.kind)).toContain('sentinel.seen')
  expect(events.map((event) => event.kind)).toContain('recap.published')
  expect(events.filter((event) => event.kind === 'fault.raised')).toEqual([])
  expect(JSON.parse(await readFile(scenario.sentinelPath, 'utf8'))).toMatchObject({ task: scenario.task, status: 'done' })
  expect(await readFile(join(scenario.taskRepo.cwd, 'adopt-night-proof.txt'), 'utf8'))
    .toBe('Completed through the adopted Positronic daemon.\n')
  expect(await git(scenario.taskRepo.remote, 'show-ref', '--verify', 'refs/heads/night/adopted'))
    .toContain('refs/heads/night/adopted')
  const calls = (await readFile(join(scenario.herdrData, 'calls.jsonl'), 'utf8'))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(calls).toContainEqual(expect.objectContaining({ kind: 'agent.start', name: scenario.task, harness: 'codex' }))
  expect(calls).toContainEqual(expect.objectContaining({ kind: 'agent.prompt', name: scenario.task, harness: 'codex', pushed: true }))
  await assertNoOldEngineFallback(scenario)
}

async function stopDaemon(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): Promise<void> {
  const exited = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not stop after ${signal}`)), 5_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
  child.kill(signal)
  await exited
}

it('runs an adopted-instance night through the daemon with the old-engine executable refusing', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-adopt-night-'))
  const scenario = await prepareNight(scratch)
  let child: ReturnType<typeof spawn> | undefined
  try {
    await adoptInstance(scenario)
    child = startDaemon(scenario)
    const events = await readThroughRecap(scenario, child)
    await assertNightCompleted(scenario, events)
    await stopDaemon(child, 'SIGTERM')
    // The recap is published, but run.ended still awaits its receipt.
    expect(child.exitCode).toBe(3)
  } finally {
    if (child?.exitCode === null) {
      await stopDaemon(child, 'SIGKILL')
    }
    await rm(scratch, { recursive: true, force: true })
  }
}, 150_000)

describe('old-engine fallback evidence fails closed', () => {
  const shim = async (): Promise<{ scratch: string; scenario: NightScenario }> => {
    const scratch = await mkdtemp(join(tmpdir(), 'positronic-adopt-night-fallback-'))
    const fakeBin = join(scratch, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const oldEngineLog = await installOldEngineStub(scratch, fakeBin)
    return { scratch, scenario: { fakeBin, oldEngineLog } as NightScenario }
  }

  it('passes only when the evidence log is present, readable and empty', async () => {
    const { scratch, scenario } = await shim()
    try {
      await expect(assertNoOldEngineFallback(scenario)).resolves.toBeUndefined()
    } finally { await rm(scratch, { recursive: true, force: true }) }
  })

  it('refuses the old engine and records the call', async () => {
    const { scratch, scenario } = await shim()
    try {
      const failed = await exec(join(scenario.fakeBin, 'assistant-core'), ['wake', '--lane', 'night'], {
        env: { ...process.env, POSITRONIC_OLD_ENGINE_LOG: scenario.oldEngineLog },
      }).then(() => null, (error: { code?: number; stderr?: string }) => error)
      expect(failed?.code).not.toBe(0)
      expect(failed?.stderr).toContain('old engine is disabled')
      await expect(assertNoOldEngineFallback(scenario)).rejects.toThrow(/fallback call to the old engine occurred/)
    } finally { await rm(scratch, { recursive: true, force: true }) }
  })

  it('fails when the evidence log is missing or has an unreadable line', async () => {
    const { scratch, scenario } = await shim()
    try {
      await writeFile(scenario.oldEngineLog, '{"command": ["wake"\n')
      await expect(assertNoOldEngineFallback(scenario)).rejects.toThrow(/old-engine evidence log is unreadable/)
      await rm(scenario.oldEngineLog)
      await expect(assertNoOldEngineFallback(scenario)).rejects.toThrow(/old-engine evidence log is unreadable/)
    } finally { await rm(scratch, { recursive: true, force: true }) }
  })
})
