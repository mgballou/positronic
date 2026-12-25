/**
 * Conflict row K: a pane opens only in its own instance's session.
 *
 * Two instances share one machine (one HOME, one XDG state root, one `herdr`
 * on PATH) and name different Herdr sessions. Both pane callers run through
 * their real entry points: the daemon (`src/bin.ts`) dispatching a queued
 * control-inbox row, and the CLI (`positronic handoff`). Herdr itself is a
 * fixture: a fake `herdr` first on PATH that records every argv and answers
 * with JSON. No real Herdr server is reached.
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { withoutStopTimes } from '../support/no-stop-time.js'

type Recorded = { readonly caller: string; readonly argv: readonly string[] }
type Instance = { readonly name: string; readonly session: string; readonly folder: string; readonly task: string }

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const tsx = join(root, 'node_modules/tsx/dist/cli.mjs')
const daemonBin = join(root, 'apps/daemon/src/bin.ts')
const cliBin = join(root, 'apps/cli/src/bin.ts')
const exec = promisify(execFile)

/** The fake keeps panes per session, so a pane opened in one session is invisible from the other. */
const fakeHerdrSource = (logDir: string, stateDir: string): string => `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const argv = process.argv.slice(2)
const caller = process.env.K_HERDR_CALLER ?? 'unattributed'
appendFileSync(join(${JSON.stringify(logDir)}, caller + '.jsonl'), JSON.stringify({ caller, argv }) + '\\n')
const out = (value) => process.stdout.write(JSON.stringify(value))
if (argv[0] === '--version') {
  process.stdout.write('herdr 0.0.0-fixture\\n')
  process.exit(0)
}
if (argv[0] !== '--session' || argv[1] === undefined) {
  process.stderr.write('fixture herdr refuses a call without --session\\n')
  process.exit(64)
}
const session = argv[1]
const [area, action, ...rest] = argv.slice(2)
const panesFile = join(${JSON.stringify(stateDir)}, 'panes-' + session + '.json')
const panes = (() => { try { return JSON.parse(readFileSync(panesFile, 'utf8')) } catch { return [] } })()
if (area === 'workspace' && action === 'create') {
  const label = rest[rest.indexOf('--label') + 1] ?? 'unlabelled'
  if (process.env.K_HERDR_FAIL_TASK_STARTS === '1' && label.includes('-fail-')) {
    process.stderr.write('fixture refuses queued task workspace\\n')
    process.exit(70)
  }
  const pane = 'pane-' + label
  panes.push({ pane_id: pane })
  writeFileSync(panesFile, JSON.stringify(panes))
  out({ result: { root_pane: { pane_id: pane }, workspace: { workspace_id: 'workspace-' + label } } })
} else if (area === 'pane' && action === 'list') {
  out({ result: { panes } })
} else if (area === 'pane' && action === 'read') {
  out({ result: { text: '• Done reading the brief\\n› Ask Codex to do anything\\n' } })
} else if (area === 'agent' && action === 'get') {
  out({ result: { agent: { agent_status: rest[0] === caller + '-runner' ? 'working' : 'idle', pane_id: 'pane-' + (rest[0] ?? '') } } })
} else if (area === 'agent' && action === 'list') {
  out({ result: { agents: [] } })
} else {
  out({})
}
`

/** One machine: a scratch HOME, state root and fake `herdr` shared by both instances. */
async function machine(prefix: string) {
  const scratch = await mkdtemp(join(tmpdir(), prefix))
  const home = join(scratch, 'home')
  const state = join(scratch, 'state')
  const bin = join(scratch, 'bin')
  const logs = join(scratch, 'herdr-calls')
  const fakeState = join(scratch, 'herdr-state')
  await Promise.all([home, state, bin, logs, fakeState].map((dir) => mkdir(dir, { recursive: true })))
  const script = join(scratch, 'fake-herdr.mjs')
  await writeFile(script, fakeHerdrSource(logs, fakeState))
  await writeFile(join(bin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  await chmod(join(bin, 'herdr'), 0o755)
  const baseEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    // No live Herdr, terminal multiplexer, provider, Codex or Positronic variable reaches a child.
    if (value !== undefined && !/^(HERDR|TMUX|ZELLIJ|STY$|WEZTERM|KITTY|CLAUDE|CODEX|ANTHROPIC|OPENAI|POSITRONIC|GH_|GITHUB|XDG_)/.test(key)) baseEnv[key] = value
  }
  const env = (caller: string, failTaskStarts = false): Record<string, string> => ({
    ...baseEnv,
    HOME: home,
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: join(scratch, 'xdg-config'),
    XDG_DATA_HOME: join(scratch, 'xdg-data'),
    XDG_CACHE_HOME: join(scratch, 'xdg-cache'),
    XDG_RUNTIME_DIR: join(scratch, 'xdg-runtime'),
    CODEX_HOME: join(scratch, 'codex-home'),
    GIT_CEILING_DIRECTORIES: scratch,
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    K_HERDR_CALLER: caller,
    ...(failTaskStarts ? { K_HERDR_FAIL_TASK_STARTS: '1' } : {}),
  })
  return { scratch, home, state, logs, env }
}

async function instance(
  scratch: string, home: string, name: string, session: string, harnesses: string, lanes: string,
): Promise<Instance> {
  const folder = join(scratch, `${name}-instance`)
  await mkdir(folder, { recursive: true })
  const answers = [name, folder, harnesses, harnesses, lanes]
  const config = withoutStopTimes(await questions(async () => answers.shift() ?? '', home))
  await writeConfig(config)
  const path = join(folder, 'positronic.config.json')
  const value = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  value['session'] = session
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
  return { name, session, folder, task: `${name}-pane` }
}

async function recorded(logs: string): Promise<Recorded[]> {
  const files = await readdir(logs).catch(() => [] as string[])
  const texts = await Promise.all(files.map((file) => readFile(join(logs, file), 'utf8')))
  return texts.flatMap((text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Recorded))
}

const isCall = (call: Recorded, area: string, action: string): boolean =>
  call.argv[2] === area && call.argv[3] === action

/** Each instance's calls name its session first, never the other's, and none falls back to Herdr's default. */
function expectOwnSessionOnly(calls: readonly Recorded[], instances: readonly Instance[]): void {
  expect(calls.filter((call) => call.caller === 'unattributed')).toEqual([])
  for (const call of calls) {
    if (call.argv[0] === '--version') {
      expect(call.argv).toEqual(['--version'])
      continue
    }
    expect(call.argv[0]).toBe('--session')
    expect(call.argv.filter((arg) => arg === '--session')).toHaveLength(1)
  }
  for (const own of instances) {
    const mine = calls.filter((call) => call.caller === own.name && call.argv[0] !== '--version')
    expect(mine.length).toBeGreaterThan(0)
    for (const call of mine) {
      expect(call.argv.slice(0, 2)).toEqual(['--session', own.session])
      for (const other of instances.filter((candidate) => candidate !== own)) {
        expect(call.argv).not.toContain(other.session)
      }
    }
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  // SIGTERM first: the tsx wrapper cannot relay SIGKILL, so it would leave the daemon running.
  child.kill('SIGTERM')
  await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 10_000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

it('K: two daemons on one machine open task panes only in their own Herdr sessions', async () => {
  const box = await machine('positronic-k-daemons-')
  const children: ChildProcess[] = []
  const stderr = new Map<string, string>()
  try {
    const instances = [
      await instance(box.scratch, box.home, 'nova', 'nova-sess', 'codex', 'night@00:00-23:59'),
      await instance(box.scratch, box.home, 'sol', 'sol-sess', 'codex', 'night@00:00-23:59'),
    ]
    for (const own of instances) {
      const control = join(box.state, 'positronic', own.name, 'control')
      await mkdir(control, { recursive: true })
      await writeFile(join(control, '001-add.json'), JSON.stringify({
        kind: 'add',
        task: { id: own.task, budget: 1, minutes: 5, lock: null, brief: 'Open a task pane.', cwd: own.folder, workKind: 'research' },
        runId: `${own.name}-run`,
        origin: { kind: 'human', via: 'cli' },
      }))
      const child = spawn(process.execPath, [
        tsx, daemonBin, '--config', own.folder, '--lane', 'night', '--run', `${own.name}-run`,
      ], { cwd: root, env: box.env(own.name), stdio: ['ignore', 'ignore', 'pipe'] })
      stderr.set(own.name, '')
      child.stderr?.on('data', (chunk: Buffer) => { stderr.set(own.name, `${stderr.get(own.name) ?? ''}${chunk.toString()}`) })
      children.push(child)
    }

    // Wait until each daemon has launched its task pane and polled its pane at least once.
    const deadline = Date.now() + 90_000
    const ready = (calls: readonly Recorded[]): boolean => instances.every((own) => {
      const mine = calls.filter((call) => call.caller === own.name)
      return mine.some((call) => isCall(call, 'agent', 'start')) && mine.some((call) => isCall(call, 'pane', 'list'))
    })
    let calls = await recorded(box.logs)
    while (!ready(calls) && Date.now() < deadline && children.every((child) => child.exitCode === null)) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      calls = await recorded(box.logs)
    }
    if (!ready(calls)) {
      throw new Error(`Daemons did not launch both task panes: ${JSON.stringify(calls)} ${JSON.stringify([...stderr])}`)
    }
    await Promise.all(children.map(stop))
    calls = await recorded(box.logs)

    for (const own of instances) {
      const create = calls.find((call) => call.caller === own.name && isCall(call, 'workspace', 'create'))
      expect(create?.argv.slice(0, 4)).toEqual(['--session', own.session, 'workspace', 'create'])
      expect(create?.argv[create.argv.indexOf('--label') + 1]).toBe(own.task)
      const start = calls.find((call) => call.caller === own.name && isCall(call, 'agent', 'start'))
      expect(start?.argv.slice(0, 5)).toEqual(['--session', own.session, 'agent', 'start', own.task])
      // The task's own name reaches Herdr only through its instance's session.
      for (const call of calls.filter((candidate) => candidate.argv.includes(own.task))) {
        expect(call.argv.slice(0, 2)).toEqual(['--session', own.session])
      }
    }
    expectOwnSessionOnly(calls, instances)
  } finally {
    await Promise.all(children.map(stop))
    await rm(box.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 180_000)

it('K: real daemon entries start a helper for each busy instance in its own Herdr session', async () => {
  const box = await machine('positronic-k-helper-daemons-')
  const children: ChildProcess[] = []
  const stderr = new Map<string, string>()
  try {
    const instances = [
      await instance(box.scratch, box.home, 'nova', 'nova-sess', 'codex', 'night@00:00-23:59'),
      await instance(box.scratch, box.home, 'sol', 'sol-sess', 'codex', 'night@00:00-23:59'),
    ]
    for (const own of instances) {
      const control = join(box.state, 'positronic', own.name, 'control')
      await mkdir(control, { recursive: true })
      for (const index of [1, 2, 3]) {
        await writeFile(join(control, `00${index}-add.json`), JSON.stringify({
          kind: 'add',
          task: { id: `${own.name}-fail-${index}`, budget: 1, minutes: 5, lock: null,
            brief: 'Exercise the helper after the queued task start fails.', cwd: own.folder, workKind: 'research' },
          runId: `${own.name}-helper-run`,
          origin: { kind: 'human', via: 'cli' },
        }))
      }
      const child = spawn(process.execPath, [
        tsx, daemonBin, '--config', own.folder, '--lane', 'night', '--run', `${own.name}-helper-run`,
      ], { cwd: root, env: box.env(own.name, true), stdio: ['ignore', 'ignore', 'pipe'] })
      stderr.set(own.name, '')
      child.stderr?.on('data', (chunk: Buffer) => { stderr.set(own.name, `${stderr.get(own.name) ?? ''}${chunk.toString()}`) })
      children.push(child)
    }

    const deadline = Date.now() + 120_000
    const helpersReady = (calls: readonly Recorded[]): boolean => instances.every((own) => {
      const mine = calls.filter((call) => call.caller === own.name)
      return mine.some((call) => isCall(call, 'agent', 'start') && call.argv[4]?.includes('-helper-')) &&
        mine.some((call) => isCall(call, 'agent', 'prompt') && call.argv[4]?.includes('-helper-'))
    })
    let calls = await recorded(box.logs)
    while (!helpersReady(calls) && Date.now() < deadline && children.every((child) => child.exitCode === null)) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      calls = await recorded(box.logs)
    }
    if (!helpersReady(calls)) {
      throw new Error(`Daemons did not start both helpers: ${JSON.stringify(calls)} ${JSON.stringify([...stderr])}`)
    }
    await Promise.all(children.map(stop))
    calls = await recorded(box.logs)
    for (const own of instances) {
      const helperCalls = calls.filter((call) => call.caller === own.name && call.argv.some((arg) => arg.includes('-helper-')))
      expect(helperCalls.length).toBeGreaterThan(0)
      for (const call of helperCalls) expect(call.argv.slice(0, 2)).toEqual(['--session', own.session])
      expect(helperCalls.some((call) => isCall(call, 'workspace', 'create'))).toBe(true)
      expect(helperCalls.some((call) => isCall(call, 'agent', 'start'))).toBe(true)
      expect(helperCalls.some((call) => isCall(call, 'agent', 'prompt'))).toBe(true)
    }
    expectOwnSessionOnly(calls, instances)
  } finally {
    await Promise.all(children.map(stop))
    await rm(box.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 240_000)

it('K: two instances\' CLI handoffs open panes only in their own Herdr sessions', async () => {
  const box = await machine('positronic-k-handoffs-')
  try {
    const instances = [
      await instance(box.scratch, box.home, 'nova', 'nova-sess', 'codex', ''),
      await instance(box.scratch, box.home, 'sol', 'sol-sess', 'codex', ''),
    ]
    const ids = new Map<string, string>()
    for (const own of instances) {
      const repo = join(box.scratch, `${own.name}-project`)
      await mkdir(repo)
      await writeFile(join(repo, 'README.md'), 'fixture handoff repository\n')
      await exec('git', ['init', repo])
      await exec('git', ['-C', repo, 'add', 'README.md'])
      await exec('git', ['-C', repo, '-c', 'user.name=Handoff Test', '-c', 'user.email=handoff-test@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial fixture'])
      const { stdout } = await exec(process.execPath, [
        tsx, cliBin, 'handoff', repo, '--ask', 'Open a task pane', '--harness', 'codex', '--folder', own.folder,
      ], { cwd: root, env: box.env(own.name), timeout: 90_000 })
      const id = stdout.split(/\s/)[0] ?? ''
      expect(id).toMatch(/^h-[a-f0-9]+$/)
      ids.set(own.name, id)
    }

    const calls = await recorded(box.logs)
    for (const own of instances) {
      const id = ids.get(own.name)!
      const create = calls.find((call) => call.caller === own.name && isCall(call, 'workspace', 'create'))
      expect(create?.argv.slice(0, 4)).toEqual(['--session', own.session, 'workspace', 'create'])
      expect(create?.argv[create.argv.indexOf('--label') + 1]).toBe(id)
      expect(calls.some((call) => call.caller === own.name && isCall(call, 'agent', 'start') && call.argv[4] === id)).toBe(true)
      expect(calls.some((call) => call.caller === own.name && isCall(call, 'agent', 'prompt') && call.argv[4] === id)).toBe(true)
      for (const call of calls.filter((candidate) => candidate.argv.includes(id))) {
        expect(call.argv.slice(0, 2)).toEqual(['--session', own.session])
      }
    }
    expectOwnSessionOnly(calls, instances)
  } finally {
    await rm(box.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 180_000)
