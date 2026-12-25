/**
 * Conflict row G through the production entry points. Two weekly windows
 * share a family cap while the first drains. Ordinary daemons run serially
 * for the pool settings case, since F34 allows one controller or daemon.
 *
 * FIXTURE EVIDENCE, not provider evidence: Herdr is a stand-in script placed
 * first on PATH. It records every call, hands back fake panes and paints a
 * fixed screen. No Codex, Claude or other paid provider runs, so nothing here
 * says how a real provider behaves; it proves only what the daemon decides and
 * which launch arguments it hands Herdr. `gh` is a stand-in too, so no call
 * reaches GitHub.
 *
 * The ordinary daemon reads the seeded control file through its own inbox;
 * the weekly controller reads a typed schedule and queue. The shared-family
 * case observes the second window's refusal and retry after the first pane closes.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { sharedCodexSolLanes } from '../../../../test/fixtures/provider-pool.js'
import { boot } from '../../src/main.js'
import { WeeklyScheduleSchema } from '../../../../packages/records/src/index.js'
import { weeklyTemplateFile } from '../../../../packages/runtime/src/weekly-files.js'
import { trustCodexCwds } from '../support/codex-trust.js'

const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const BIN = join(REPO, 'apps/daemon/src/bin.ts')
const CLI_BIN = join(REPO, 'apps/cli/src/bin.ts')
const DEVICE_FIXTURE = join(REPO, 'test/fixtures/weekly-device-preload.mjs')
const INSTANCE = 'nova'

type Call = { readonly args: readonly string[]; readonly at: number }
type LogEvent = {
  readonly kind: string
  readonly task?: string
  readonly row?: string
  readonly why?: string
  readonly at?: number
}
type Row = {
  readonly id: string
  readonly budget: number
  readonly minutes: number
  readonly planMinutes?: number
  readonly lock: null
  readonly brief: string
  readonly cwd: string
  readonly agent: { readonly kind: 'codex' | 'claude'; readonly model: string; readonly pool: string }
}
type Fixture = {
  readonly scratch: string
  readonly home: string
  readonly folder: string
  readonly state: string
  readonly control: string
  readonly fakeBin: string
  readonly herdrCalls: string
  readonly ghCalls: string
  readonly panes: string
  readonly children: { readonly child: ChildProcess; stderr: string }[]
}

/** The Herdr stand-in (fixture). Panes live in a JSON list the test may edit to close one. */
const FAKE_HERDR = String.raw`import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const callsPath = process.env.FAKE_HERDR_CALLS
const panesPath = process.env.FAKE_HERDR_PANES
if (!callsPath || !panesPath) { process.stderr.write('fake Herdr paths are missing\n'); process.exit(2) }
const argv = process.argv.slice(2)
appendFileSync(callsPath, JSON.stringify({ args: argv, at: Date.now() }) + '\n')
const args = argv[0] === '--session' ? argv.slice(2) : argv
const [area, action, ...rest] = args
const panes = () => JSON.parse(readFileSync(panesPath, 'utf8'))
const out = (value) => process.stdout.write(JSON.stringify(value))
if (area === 'workspace' && action === 'create') {
  const index = rest.indexOf('--label')
  const label = index < 0 ? 'unknown' : rest[index + 1]
  const pane = 'task-' + label
  writeFileSync(panesPath, JSON.stringify([...panes(), pane]))
  out({ result: { root_pane: { pane_id: pane }, workspace: { workspace_id: 'workspace-' + label } } })
} else if (area === 'pane' && action === 'list') {
  out({ result: { panes: panes().map((pane_id) => ({ pane_id })) } })
} else if (area === 'pane' && action === 'read') {
  out({ result: { text: 'working on the task' } })
} else if (area === 'agent' && action === 'list') {
  out({ result: { agents: [] } })
} else if (area === 'agent' && action === 'get') {
  out({ result: { agent: { agent_status: 'working' } } })
} else {
  out({})
}
`

async function makeFixture(prefix: string, configure: (config: Awaited<ReturnType<typeof questions>>) => void): Promise<Fixture> {
  const scratch = await mkdtemp(join(tmpdir(), prefix))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', INSTANCE, 'control')
  const fakeBin = join(scratch, 'fake-bin')
  const fixture: Fixture = {
    scratch, home, folder, state, control, fakeBin,
    herdrCalls: join(scratch, 'herdr-calls.jsonl'), ghCalls: join(scratch, 'gh-calls.txt'), panes: join(scratch, 'panes.json'),
    children: [],
  }
  await Promise.all([home, folder, control, fakeBin, join(scratch, 'xdg-config'), join(scratch, 'xdg-data'),
    join(scratch, 'xdg-cache'), join(scratch, 'xdg-runtime'), join(scratch, 'codex-home')].map((path) => mkdir(path, { recursive: true })))
  await writeFile(fixture.panes, '[]')
  const script = join(scratch, 'fake-herdr.mjs')
  await writeFile(script, FAKE_HERDR)
  await writeFile(join(fakeBin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  await writeFile(join(fakeBin, 'gh'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_GH_CALLS"\nexit 1\n')
  // The daemon asks Codex about its limit when a Codex pane closes: this one answers nothing.
  await writeFile(join(fakeBin, 'codex'), '#!/bin/sh\nexit 1\n')
  await Promise.all(['herdr', 'gh', 'codex'].map((program) => chmod(join(fakeBin, program), 0o755)))
  const answers = [INSTANCE, folder, 'codex', 'claude,codex', '']
  const config = await questions(async () => answers.shift()!, home)
  configure(config)
  await writeConfig(config)
  await trustCodexCwds(join(home, '.codex'), ...['night', 'noon'].map((lane) => join(folder, lane)))
  return fixture
}

/** The parent's environment without any live Herdr, terminal, provider or Positronic variable, pointed at the scratch tree. */
function isolatedEnv(fixture: Fixture): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(HERDR|TMUX|ZELLIJ|STY$|WEZTERM|KITTY|CLAUDE|CODEX|ANTHROPIC|OPENAI|POSITRONIC|GH_|GITHUB|XDG_)/.test(key)))
  return {
    ...kept,
    HOME: fixture.home,
    XDG_STATE_HOME: fixture.state,
    XDG_CONFIG_HOME: join(fixture.scratch, 'xdg-config'),
    XDG_DATA_HOME: join(fixture.scratch, 'xdg-data'),
    XDG_CACHE_HOME: join(fixture.scratch, 'xdg-cache'),
    XDG_RUNTIME_DIR: join(fixture.scratch, 'xdg-runtime'),
    CODEX_HOME: join(fixture.scratch, 'codex-home'),
    PATH: `${fixture.fakeBin}:${process.env['PATH'] ?? ''}`,
    FAKE_HERDR_CALLS: fixture.herdrCalls,
    FAKE_HERDR_PANES: fixture.panes,
    FAKE_GH_CALLS: fixture.ghCalls,
  }
}

/** Queue one row on one run through the daemon's control-inbox reader, with no other run open. */
async function seedRun(fixture: Fixture, lane: string, run: string, row: Row): Promise<void> {
  await mkdir(row.cwd, { recursive: true })
  const file = join(fixture.control, `${run}-add.json`)
  await writeFile(file, JSON.stringify({ kind: 'add', task: row, runId: run, origin: { kind: 'human', via: 'cli' } }))
  const session = await boot(['--config', fixture.folder, '--lane', lane, '--run', run], { HOME: fixture.home, XDG_STATE_HOME: fixture.state })
  try {
    const result = await session.readInputs()
    expect(result).toMatchObject({ applied: 1, refused: 0 })
  } finally {
    await session.close()
  }
  await rm(file)
}

function spawnLane(fixture: Fixture, args: readonly string[]): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
    cwd: REPO, env: isolatedEnv(fixture), stdio: ['ignore', 'ignore', 'pipe'],
  })
  const entry = { child, stderr: '' }
  child.stderr?.on('data', (chunk: Buffer) => { entry.stderr += chunk.toString() })
  fixture.children.push(entry)
  return child
}

function spawnDaemon(fixture: Fixture, lane: string, run: string): ChildProcess {
  return spawnLane(fixture, [BIN, '--config', fixture.folder, '--lane', lane, '--run', run])
}

const weeklyFiles = (folder: string) => ({ template: join(folder, 'weekly.json'), queue: join(folder, 'weekly-queue.json') })

async function startWeeklyLane(fixture: Fixture, lane: string, first: Row, second: Row) {
  const files = weeklyFiles(fixture.folder)
  const start = new Date(Date.now() - 10_000)
  const boundary = new Date(Date.now() + 20_000)
  const end = new Date(Date.now() + 2 * second.minutes * 60_000) // room for the row however long it waits here
  const time = (value: Date) => value.toISOString().slice(11, 19)
  const memory = join(fixture.fakeBin, 'windows-memory')
  await writeFile(memory, '#!/bin/sh\nprintf "16777216\\n"\n', { mode: 0o755 })
  await weeklyTemplateFile.write(files.template, WeeklyScheduleSchema.parse({
    version: 1, zone: 'UTC', workTypes: ['early', 'late'],
    gpuProbe: [process.execPath, '-e', 'console.log("0, 0")'], offload: [process.execPath, '-e', 'process.exit(97)'],
    windowsMemoryExecutable: memory,
    gates: { memoryFreeGB: 0.001, diskFreeGB: 0.001, loadHigh: 100000, swapWindowMs: 100, swapPagesPerSecond: 1000000000 },
    runs: [
      { id: 'early', title: 'Early', days: [start.getUTCDay()], at: time(start), until: time(boundary), workTypes: ['early'] },
      { id: 'late', title: 'Late', days: [boundary.getUTCDay()], at: time(boundary), until: time(end), workTypes: ['late'] },
    ],
  }))
  for (const row of [first, second]) await mkdir(row.cwd, { recursive: true })
  await writeFile(files.queue, JSON.stringify({ rows: [{ ...first, workType: 'early' }, { ...second, workType: 'late' }] }))
  spawnLane(fixture, ['--import', DEVICE_FIXTURE, CLI_BIN, 'schedule', 'run', '--folder', fixture.folder, '--lane', lane])
  return {
    firstRun: `weekly-${lane}-${start.toISOString().slice(0, 10)}-early`,
    secondRun: `weekly-${lane}-${boundary.toISOString().slice(0, 10)}-late`,
  }
}

async function stopLane(fixture: Fixture, child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill('SIGTERM')
    await Promise.race([exited, pause(10_000)])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  }
  const index = fixture.children.findIndex((entry) => entry.child === child)
  if (index >= 0) fixture.children.splice(index, 1)
}

async function cleanup(fixture: Fixture): Promise<void> {
  await Promise.all(fixture.children.map(({ child }) => stopLane(fixture, child)))
  await rm(fixture.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

async function readJsonLines<T>(path: string): Promise<T[]> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
}

const readEvents = (fixture: Fixture, run: string) =>
  readJsonLines<LogEvent>(join(fixture.state, 'positronic', INSTANCE, 'runs', run, 'log.jsonl'))
const readCalls = (fixture: Fixture) => readJsonLines<Call>(fixture.herdrCalls)

/** Every `herdr agent start` the stand-in recorded, with the agent name and the arguments after `--`. */
async function agentStarts(fixture: Fixture): Promise<{ readonly name: string; readonly kind: string; readonly rest: readonly string[]; readonly at: number }[]> {
  return (await readCalls(fixture)).flatMap((call) => {
    const at = call.args.indexOf('agent')
    if (at < 0 || call.args[at + 1] !== 'start') return []
    const dashes = call.args.indexOf('--')
    return [{
      name: call.args[at + 2] ?? '',
      kind: call.args[call.args.indexOf('--kind') + 1] ?? '',
      rest: dashes < 0 ? [] : call.args.slice(dashes + 1),
      at: call.at,
    }]
  })
}

async function waitFor<T>(fixture: Fixture, read: () => Promise<T>, ready: (value: T) => boolean, what: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (ready(value)) return value
    const dead = fixture.children.find(({ child }) => child.exitCode !== null || child.signalCode !== null)
    if (dead !== undefined) throw new Error(`A daemon exited while waiting for ${what}: ${dead.stderr.slice(-2000)}`)
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await pause(200)
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const startedTasks = (events: readonly LogEvent[]) => events.filter((event) => event.kind === 'task.started').map((event) => event.task)

it('G: a weekly window waits for a Sol slot held by the draining window', async () => {
  const fixture = await makeFixture('positronic-g-entry-cap-', (config) => {
    config.lanes = sharedCodexSolLanes.map((lane, index) => ({
      // No `until`: these daemons read the real clock, and a stop time would refuse the row at some hours of the day.
      name: lane.name, at: index === 0 ? '23:00' : '22:00', on: true,
      pool: lane.pool, familyCaps: { ...lane.familyCaps },
      ...(lane.name === 'noon' ? { weekly: weeklyFiles(config.folder) } : {}),
    }))
  })
  const rowFor = (lane: string): Row => ({
    id: `${lane}-sol`, budget: 1, minutes: 15, lock: null, brief: `Work in ${lane}.`,
    cwd: join(fixture.folder, lane), agent: { kind: 'codex', model: 'sol@6.1', pool: 'codex' },
  })
  try {
    // Planned to fit the short first window; its pane stays open past the boundary.
    const first = { ...rowFor('night'), planMinutes: 0.05 }, second = rowFor('noon')
    const { firstRun, secondRun } = await startWeeklyLane(fixture, 'noon', first, second)
    await waitFor(fixture, () => readEvents(fixture, firstRun), (events) => startedTasks(events).length === 1, 'first window start')
    expect(await agentStarts(fixture)).toMatchObject([{ name: first.id, kind: 'codex', rest: ['--approve-for-me', '-m', 'sol@6.1'] }])

    const held = await waitFor(fixture, async () => ({ events: await readEvents(fixture, secondRun), starts: await agentStarts(fixture) }),
      ({ events, starts }) => starts.length > 1 || events.some((event) =>
        event.kind === 'queue.rowRefused' && event.row === second.id && event.why === 'at-the-family-cap'),
      'the weekly lane to record its family-cap refusal')
    expect(held.starts.map((start) => start.name)).toEqual([first.id])
    expect(startedTasks(held.events)).toEqual([])

    await pause(4_000)
    expect((await agentStarts(fixture)).map((start) => start.name)).toEqual([first.id])

    // Removing the first window's pane frees the shared Sol slot.
    await writeFile(fixture.panes, JSON.stringify([]))
    const closedAt = Date.now()
    const starts = await waitFor(fixture, () => agentStarts(fixture), (seen) => seen.length >= 2, 'the held Sol row to start')
    expect(starts.map((start) => start.name)).toEqual([first.id, second.id])
    expect(starts[1]!.at).toBeGreaterThanOrEqual(closedAt)
    const events = await waitFor(fixture, () => readEvents(fixture, secondRun),
      (seen) => startedTasks(seen).length === 1, 'the weekly lane to record the start')
    expect(startedTasks(events)).toEqual([second.id])

    await pause(3_000)
    expect((await agentStarts(fixture)).map((start) => start.name)).toEqual([first.id, second.id])
    const calls = await readCalls(fixture)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.filter((call) => call.args[0] !== '--session' || call.args[1] !== INSTANCE)).toEqual([])
    expect(await readFile(fixture.ghCalls, 'utf8').catch(() => '')).toBe('')
  } finally {
    await cleanup(fixture)
  }
}, 240_000)

it('G: two sequential daemon runs on different Claude pools launch each pane with its own pool\'s permission mode and settings file', async () => {
  const settings = { gateway: '', claude: '' }
  const fixture = await makeFixture('positronic-g-entry-settings-', (config) => {
    settings.gateway = join(config.folder, 'gateway-permissions.json')
    settings.claude = join(config.folder, 'claude-permissions.json')
    config.pools = {
      gateway: { concurrency: 1, agent: { permissionMode: 'dontAsk', settings: settings.gateway } },
      claude: { concurrency: 1, agent: { permissionMode: 'acceptEdits', settings: settings.claude } },
    }
    config.lanes = [
      { name: 'night', at: '23:00', on: true, pool: 'gateway' },
      { name: 'noon', at: '22:00', on: true, pool: 'claude' },
    ]
  })
  const lanes = [
    { lane: 'night', run: 'g-gateway-run', task: 'gateway-row', pool: 'gateway' },
    { lane: 'noon', run: 'g-claude-run', task: 'claude-row', pool: 'claude' },
  ] as const
  try {
    // The daemon holds a row whose allowlist or Claude login is not there (FM-PM-04), so both exist.
    for (const file of Object.values(settings)) await writeFile(file, JSON.stringify({ permissions: { allow: ['Read'] } }))
    await writeFile(join(fixture.home, '.claude.json'), '{}\n')
    for (const { lane, run, task, pool } of lanes) {
      await seedRun(fixture, lane, run, {
        id: task, budget: 1, minutes: 15, lock: null, brief: `Work in ${task}.`,
        cwd: join(fixture.folder, lane), agent: { kind: 'claude', model: 'sonnet', pool },
      })
    }
    for (const { lane, run, task } of lanes) {
      const child = spawnDaemon(fixture, lane, run)
      const events = await waitFor(fixture, () => readEvents(fixture, run),
        (seen) => startedTasks(seen).length === 1, `${run} to record its start`)
      expect(startedTasks(events)).toEqual([task])
      await stopLane(fixture, child)
    }

    const starts = await agentStarts(fixture)
    expect(starts.map((start) => start.name).sort()).toEqual(['claude-row', 'gateway-row'])
    for (const start of starts) {
      expect(start.kind).toBe('claude')
      const own = start.name === 'gateway-row'
        ? { mode: 'dontAsk', file: settings.gateway, other: settings.claude }
        : { mode: 'acceptEdits', file: settings.claude, other: settings.gateway }
      const modeAt = start.rest.indexOf('--permission-mode')
      const settingsAt = start.rest.indexOf('--settings')
      expect(start.rest.filter((arg) => arg === '--permission-mode')).toHaveLength(1)
      expect(start.rest.filter((arg) => arg === '--settings')).toHaveLength(1)
      expect(start.rest[modeAt + 1]).toBe(own.mode)
      expect(start.rest[settingsAt + 1]).toBe(own.file)
      expect(start.rest).not.toContain(own.other)
    }
    expect((await readCalls(fixture)).filter((call) => call.args[0] !== '--session' || call.args[1] !== INSTANCE)).toEqual([])
  } finally {
    await cleanup(fixture)
  }
}, 240_000)
