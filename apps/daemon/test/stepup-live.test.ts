import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { waitForProgress } from './support/progress-wait.js'

/*
 * M8 follow-up item 3 through the daemon's production entry point (`src/bin.ts`):
 * a real config, a real control-inbox `add` row naming a work kind, the real
 * launcher and the real one-second poll. Only Herdr is a fixture: a stub binary
 * whose pane never changes, so the row stalls on the daemon's wall clock until
 * live supervision steps it up the routed chain.
 */

type LogEvent = {
  readonly kind: string
  readonly task?: string
  readonly fromModel?: string | null
  readonly fromEffort?: string | null
  readonly toModel?: string
  readonly toEffort?: string | null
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
type Row = { readonly workKind: string; readonly routingOverride?: object }
type Harness = 'claude' | 'codex'
type Configure = (config: Awaited<ReturnType<typeof questions>>) => void

const stallText = 'person is typing'
/**
 * A wait fails 90 s after the daemon's last real event, so a stuck one must have room to say which
 * wait it was before the test's own limit. On a slow runner step-up alone has taken over 120 s.
 */
const STEPUP_LIMIT_MS = 300_000

it.concurrent('steps a stalled research row from sonnet high to opus high and records both ends', async () => {
  const fixture = await makeFixture('stepup-research', { workKind: 'research' }, 'claude')
  const child = fixture.children[0]!
  try {
    await waitForSpawn(child)
    const startedAt = Date.now()
    const events = await waitFor(fixture, child, () => readEvents(fixture), (seen) => seen.some((event) => event.kind === 'task.stepped_up'), 'task.stepped_up')
    const elapsedMs = Date.now() - startedAt
    expect(events.find((event) => event.kind === 'task.stepped_up')).toMatchObject({
      task: fixture.task, fromModel: 'sonnet', fromEffort: 'high', toModel: 'opus', toEffort: 'high',
    })
    expect(events.map((event) => event.kind).indexOf('task.status_asked')).toBeLessThan(events.map((event) => event.kind).indexOf('task.approach_asked'))
    expect(events.map((event) => event.kind).indexOf('task.approach_asked')).toBeLessThan(events.map((event) => event.kind).indexOf('task.stepped_up'))
    expect(elapsedMs).toBeGreaterThan(5_000)
  } finally {
    await cleanup(fixture)
  }
}, STEPUP_LIMIT_MS)

/*
 * A normal row gets one step-up, so Fable can only matter when the row's own
 * chain makes Fable its first link. The same row runs with the flag on and
 * with it absent: it moves to Fable, or it settles on `task.stuck`.
 */
const fableChain = { workKind: 'open-code', routingOverride: { family: 'opus', effort: 'high', chain: [{ family: 'fable', effort: 'high' }] } }

it.concurrent('steps to Fable only because supervision.fable.enabled is true in the instance config', async () => {
  const fixture = await makeFixture('stepup-fable-on', fableChain, 'claude', (config) => {
    config.supervision = { fable: { enabled: true } }
  })
  const child = fixture.children[0]!
  try {
    await waitForSpawn(child)
    const events = await waitFor(fixture, child, () => readEvents(fixture), (seen) => seen.some((event) => event.kind === 'task.stepped_up'), 'task.stepped_up')
    expect(events.find((event) => event.kind === 'task.stepped_up')).toMatchObject({
      fromModel: 'opus', fromEffort: 'high', toModel: 'fable', toEffort: 'high',
    })
  } finally {
    await cleanup(fixture)
  }
}, STEPUP_LIMIT_MS)

it.concurrent('never steps to Fable when the instance config leaves supervision.fable.enabled out', async () => {
  const fixture = await makeFixture('stepup-fable-off', fableChain, 'claude')
  const child = fixture.children[0]!
  try {
    await waitForSpawn(child)
    const events = await waitFor(fixture, child, () => readEvents(fixture), (seen) => seen.some((event) => event.kind === 'task.stuck'), 'task.stuck')
    expect(events.map((event) => event.kind)).not.toContain('task.stepped_up')
    expect(JSON.stringify(events)).not.toContain('"toModel":"fable"')
  } finally {
    await cleanup(fixture)
  }
}, STEPUP_LIMIT_MS)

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
    writeFile(join(scratch, 'pane-screen.txt'), stallText),
  ])
  const answers = ['nova', folder, harness, harness, 'night@00:00-23:59']
  const config = withoutStopTimes(await questions(async () => answers.shift()!, home))
  configure?.(config)
  await writeConfig(config)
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
  fixture: Fixture, child: ReturnType<typeof spawn>, read: () => Promise<T>, ready: (value: T) => boolean, description: string,
): Promise<T> {
  // Only the event log: the fake herdr's call log grows with the daemon's pane polls every second.
  return waitForProgress(child, read, ready, [fixture.eventLog], description)
}

async function readEvents(fixture: Fixture): Promise<LogEvent[]> {
  const text = await readFile(fixture.eventLog, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogEvent)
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
