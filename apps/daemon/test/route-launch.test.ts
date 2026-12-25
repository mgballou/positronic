import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { trustCodexCwds } from './support/codex-trust.js'

/*
 * Launch routing through the daemon's production entry point (`src/bin.ts`): a real
 * config, a real control-inbox `add` row naming a work kind, and the real
 * launcher. Only Herdr is a fixture: a stub `herdr` binary that records its
 * arguments. The test proves the launcher starts the harness with the model and
 * effort the log's `routing.resolved` names.
 */

type HerdrCall = { readonly command: string; readonly args: readonly string[] }
type LogEvent = {
  readonly kind: string
  readonly task?: string
  readonly model?: string
  readonly effort?: string
  readonly source?: string
  readonly workKind?: string
}
type Fixture = {
  readonly scratch: string
  readonly fakeCalls: string
  readonly fakeBin: string
  readonly home: string
  readonly folder: string
  readonly state: string
  readonly eventLog: string
  readonly task: string
  readonly run: string
  readonly children: ReturnType<typeof spawn>[]
}
type Row = {
  readonly workKind: string
  readonly routingOverride?: { readonly family?: string; readonly effort?: string }
  readonly agent?: { readonly kind?: string; readonly model?: string; readonly pool?: string }
}
type Configure = (config: Awaited<ReturnType<typeof questions>>) => void | Promise<void>

const cases: readonly { readonly name: string; readonly row: Row; readonly model: string; readonly effort: string; readonly source: string }[] = [
  { name: 'a table work kind', row: { workKind: 'research' }, model: 'sonnet', effort: 'high', source: 'table' },
  { name: 'a lookup work kind', row: { workKind: 'lookup' }, model: 'haiku', effort: 'low', source: 'table' },
  {
    name: 'a row override', row: { workKind: 'lookup', routingOverride: { family: 'sonnet', effort: 'high' } },
    model: 'sonnet', effort: 'high', source: 'override',
  },
]

type Harness = 'claude' | 'codex'
const harness: Harness = 'claude'

for (const [index, scenario] of cases.entries()) {
  it.concurrent(`launches ${harness} on the recorded route for ${scenario.name}`, async () => {
    const fixture = await makeFixture(`route-launch-${harness}-${index}`, scenario.row, harness)
    const child = fixture.children[0]!
    try {
      await waitForSpawn(child)
      const events = await waitFor(child, () => readEvents(fixture), (seen) => seen.some((event) => event.kind === 'task.started'), 'task start')
      const routed = events.find((event) => event.kind === 'routing.resolved' && event.task === fixture.task)
      expect(routed).toMatchObject({ model: scenario.model, effort: scenario.effort, source: scenario.source })
      const calls = await waitFor(child, () => readCalls(fixture), (seen) => seen.some(launchesClaude), 'harness launch')
      const launch = calls.find(launchesClaude)!
      const rest = launch.args.slice(launch.args.indexOf('--') + 1)
      expect(rest[rest.indexOf('--model') + 1]).toBe(scenario.model)
      expect(rest[rest.indexOf('--effort') + 1]).toBe(scenario.effort)
    } finally {
      await cleanup(fixture)
    }
  }, 60_000)
}

/*
 * M8 follow-up item 2: the same entry point, now with the launch flags the
 * routed effort alone left out. The pool's permission mode and settings reach a
 * Claude pane, and a Codex pane's flags are each named once. The instance config
 * names no agent repo, so no `--add-dir` is sent (the grant is pinned in
 * `supervise.test.ts`).
 */
it.concurrent('launches claude with its pool\'s permission mode and settings beside the routed effort', async () => {
  let allowlist = ''
  const fixture = await makeFixture('launch-flags-claude', { workKind: 'research', agent: { kind: 'claude', model: 'sonnet', pool: 'unattended' } }, 'claude', async (config) => {
    // The daemon holds a row whose allowlist or Claude login is not there (FM-PM-04), so both exist.
    allowlist = join(config.folder, 'unattended.json')
    await writeFile(allowlist, JSON.stringify({ permissions: { allow: ['Read'] } }))
    await writeFile(join(dirname(config.roots.claude), '.claude.json'), '{}\n')
    config.pools = { unattended: { concurrency: 1, agent: { permissionMode: 'dontAsk', settings: allowlist } } }
  })
  const child = fixture.children[0]!
  try {
    await waitForSpawn(child)
    const calls = await waitFor(child, () => readCalls(fixture), (seen) => seen.some(launchesClaude), 'harness launch')
    const rest = calls.find(launchesClaude)!.args
    expect(rest.slice(rest.indexOf('--') + 1)).toEqual([
      '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'dontAsk', '--settings', allowlist,
    ])
  } finally {
    await cleanup(fixture)
  }
}, 60_000)

it.concurrent('launches codex once-each with the routed effort, and no `var` grant while the instance names no agent repo', async () => {
  const fixture = await makeFixture('launch-flags-codex', {
    workKind: 'research', agent: { kind: 'codex', model: 'gpt-6-luna' },
  }, 'codex')
  const child = fixture.children[0]!
  try {
    await waitForSpawn(child)
    const calls = await waitFor(child, () => readCalls(fixture), (seen) => seen.some(launches('codex')), 'harness launch')
    const rest = calls.find(launches('codex'))!.args
    expect(rest.slice(rest.indexOf('--') + 1)).toEqual([
      '--approve-for-me', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="high"',
    ])
  } finally {
    await cleanup(fixture)
  }
}, 60_000)

function launches(kind: Harness): (call: HerdrCall) => boolean {
  return (call) => call.args[0] === 'agent' && call.args[1] === 'start' && call.args[call.args.indexOf('--kind') + 1] === kind
}
const launchesClaude = launches('claude')

async function makeFixture(name: string, row: Row, harness: Harness, configure?: Configure): Promise<Fixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-route-launch-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const fakeBin = join(scratch, 'fake-bin')
  const fakeHerdr = join(fakeBin, 'herdr')
  const fakeScript = join(scratch, 'fake-herdr.ts')
  const fakeCalls = join(scratch, 'herdr.jsonl')
  const paneIds = join(scratch, 'panes.json')
  const task = name
  const run = `${name}-run`
  const eventLog = join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([
    mkdir(home, { recursive: true }), mkdir(folder, { recursive: true }),
    mkdir(fakeBin, { recursive: true }), mkdir(control, { recursive: true }),
    writeFile(paneIds, JSON.stringify([{ pane_id: 'nova' }])),
    writeFile(join(scratch, 'pane-screen.txt'), 'idle'),
  ])
  const answers = ['nova', folder, harness, harness, 'night@00:00-23:59']
  const config = withoutStopTimes(await questions(async () => answers.shift()!, home))
  await configure?.(config)
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)
  await writeFile(join(control, '001-add.json'), JSON.stringify({
    kind: 'add', task: { id: task, budget: 1, minutes: 5, lock: null, brief: 'Do the routed work.', cwd: folder, ...row },
    runId: run,
    origin: { kind: 'human', via: 'cli' },
  }))
  await writeFile(fakeScript, fakeHerdrSource)
  await writeFile(fakeHerdr, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'node_modules/tsx/dist/cli.mjs')}" "${fakeScript}" "$@"\n`)
  await chmod(fakeHerdr, 0o755)
  const fixture: Fixture = { scratch, fakeCalls, fakeBin, home, folder, state, eventLog, task, run, children: [] }
  fixture.children.push(spawnDaemon(fixture))
  return fixture
}

function spawnDaemon(fixture: Fixture): ReturnType<typeof spawn> {
  return spawn(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', fixture.folder, '--lane', 'night', '--run', fixture.run,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env, HOME: fixture.home, XDG_STATE_HOME: fixture.state,
      PATH: `${fixture.fakeBin}:${process.env['PATH'] ?? ''}`,
      FAKE_HERDR_CALLS: fixture.fakeCalls,
      FAKE_HERDR_PANES: join(fixture.scratch, 'panes.json'),
      FAKE_HERDR_SCREEN: join(fixture.scratch, 'pane-screen.txt'),
    },
    stdio: 'ignore',
  })
}

async function waitForSpawn(child: ReturnType<typeof spawn>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
}

async function waitFor<T>(
  child: ReturnType<typeof spawn>, read: () => Promise<T>, ready: (value: T) => boolean, description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let value = await read()
  while (Date.now() < deadline && !ready(value) && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
  }
  if (!ready(value)) throw new Error(`Timed out waiting for ${description}`)
  return value
}

async function readEvents(fixture: Fixture): Promise<LogEvent[]> {
  const text = await readFile(fixture.eventLog, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogEvent)
}

async function readCalls(fixture: Fixture): Promise<HerdrCall[]> {
  const text = await readFile(fixture.fakeCalls, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as HerdrCall)
}

async function cleanup(fixture: Fixture): Promise<void> {
  for (const child of fixture.children) {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }
  }
  await rm(fixture.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

const fakeHerdrSource = `
import { appendFile, readFile, writeFile } from 'node:fs/promises'

async function main(): Promise<void> {
const callsPath = process.env['FAKE_HERDR_CALLS']
const panesPath = process.env['FAKE_HERDR_PANES']
const screenPath = process.env['FAKE_HERDR_SCREEN']
if (callsPath === undefined || panesPath === undefined || screenPath === undefined) throw new Error('fake Herdr paths are required')
const argv = process.argv.slice(2)
const args = argv[0] === '--session' ? argv.slice(2) : argv
const [area, action, ...rest] = args
const call = {
  command: [area, action].filter(Boolean).join(' '),
  args,
  ...(area === 'pane' && action === 'read' || area === 'agent' && action === 'get'
    ? { screen: await readFile(screenPath, 'utf8') } : {}),
}
await appendFile(callsPath, JSON.stringify(call) + '\\n')

if (area === 'workspace' && action === 'create') {
  const labelIndex = rest.indexOf('--label')
  const label = labelIndex < 0 ? 'unknown-task' : rest[labelIndex + 1]
  if (label === undefined) throw new Error('workspace label is missing')
  const pane = 'task-' + label
  const panes = JSON.parse(await readFile(panesPath, 'utf8')) as Array<{ pane_id: string }>
  panes.push({ pane_id: pane })
  await writeFile(panesPath, JSON.stringify(panes))
  process.stdout.write(JSON.stringify({ result: { root_pane: { pane_id: pane }, workspace: { workspace_id: 'workspace-' + label } } }))
} else if (area === 'pane' && action === 'list') {
  process.stdout.write(JSON.stringify({ result: { panes: JSON.parse(await readFile(panesPath, 'utf8')) } }))
} else if (area === 'pane' && action === 'read') {
  process.stdout.write(JSON.stringify({ result: { text: call.screen } }))
} else if (area === 'agent' && action === 'get') {
  process.stdout.write(JSON.stringify({ result: { agent: { agent_status: call.screen === 'person is typing' ? 'working' : 'idle' } } }))
} else {
  process.stdout.write('{}')
}
}

void main()
`
