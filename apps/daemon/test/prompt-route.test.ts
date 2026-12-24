import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { boot } from '../src/main.js'
import { ruleId, taskId, taskRoleBounds } from '../../../packages/deciding/src/index.js'

const harnesses = ['claude', 'codex', 'cursor', 'copilot', 'opencode'] as const
type Harness = (typeof harnesses)[number]

type HerdrCall = { readonly command: string; readonly args: readonly string[]; readonly screen?: string }
type LogEvent = { readonly kind: string; readonly task?: string; readonly pane?: string; readonly fault?: { readonly agent?: string } }
type Fixture = {
  readonly scratch: string
  readonly fakeCalls: string
  readonly fakeBin: string
  readonly home: string
  readonly folder: string
  readonly state: string
  readonly eventLog: string
  readonly paneScreen: string
  readonly task: string
  readonly run: string
  readonly brief: string
  readonly children: ReturnType<typeof spawn>[]
}

// Every wait below ends on an event: a daemon call recorded, a log event, or a daemon exit.
// These bounds only fire when the daemon hangs for real; a slow hosted runner must not reach them.
const waitBoundMs = 90_000
const testBoundMs = 300_000

for (const harness of harnesses) {
  it.concurrent(`routes daemon prompts to the ${harness} task pane and holds chat messages during typing`, async () => {
    await runPromptRoute(harness)
  }, testBoundMs)
}

async function runPromptRoute(harness: Harness): Promise<void> {
  const fixture = await makeFixture(harness)
  const child = fixture.children[0]!
  try {
    await waitForSpawn(child)
    const events = await waitFor(child, () => readEvents(fixture), (seen) =>
      seen.some((event) => event.kind === 'task.started'), 'daemon task start')
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'task.started', task: fixture.task, pane: `task-${fixture.task}`,
    }))
    const calls = await waitFor(child, () => readCalls(fixture), (seen) =>
      seen.some((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === fixture.task), 'task prompt delivery')
    // The lane wake goes to the run pane first; the task pane gets its role and its brief alone.
    const prompts = calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === fixture.task)
    expect(prompts).toEqual([expect.objectContaining({ args: ['agent', 'prompt', fixture.task, `${taskRoleBounds('nova')}\n\nYou are the agent for task ${fixture.task}.\n\n${fixture.brief}`] })])
    await exerciseInboxWhilePaneChanges(fixture)
    expect(child.exitCode).toBe(0)
  } finally {
    await cleanup(fixture)
  }
}

async function makeFixture(harness: Harness): Promise<Fixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-prompt-route-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const fakeBin = join(scratch, 'fake-bin')
  const fakeHerdr = join(fakeBin, 'herdr')
  const fakeScript = join(scratch, 'fake-herdr.ts')
  const fakeCalls = join(scratch, 'herdr.jsonl')
  const paneIds = join(scratch, 'panes.json')
  const paneScreen = join(scratch, 'pane-screen.txt')
  const chatPane = 'nova'
  const task = `route-${harness}`
  const run = `prompt-route-${harness}`
  const brief = `Use the selected ${harness} task pane for this exact brief.`
  const eventLog = join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([
    mkdir(home, { recursive: true }), mkdir(folder, { recursive: true }),
    mkdir(fakeBin, { recursive: true }), mkdir(control, { recursive: true }),
    writeFile(paneIds, JSON.stringify([{ pane_id: chatPane }])), writeFile(paneScreen, 'person is typing'),
  ])
  const answers = ['nova', folder, harness, harness, 'night@00:00-23:59']
  await writeConfig(withoutStopTimes(await questions(async () => answers.shift()!, home)))
  await writeFile(join(control, '001-add.json'), JSON.stringify({
    kind: 'add', task: { id: task, budget: 1, minutes: 5, lock: null, brief, cwd: folder },
    runId: run,
    origin: { kind: 'human', via: 'cli' },
  }))
  await writeFile(fakeScript, fakeHerdrSource)
  await writeFile(fakeHerdr, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'node_modules/tsx/dist/cli.mjs')}" "${fakeScript}" "$@"\n`)
  await chmod(fakeHerdr, 0o755)
  const fixture: Fixture = {
    scratch, fakeCalls, fakeBin, home, folder, state, eventLog, paneScreen, task, run, brief, children: [],
  }
  fixture.children.push(spawnDaemon(fixture))
  return fixture
}

async function exerciseInboxWhilePaneChanges(fixture: Fixture): Promise<void> {
  const child = fixture.children[0]!
  await stopDaemon(child)
  await seedBlockedReport(fixture)
  const reportDaemon = spawnDaemon(fixture)
  fixture.children.push(reportDaemon)
  await waitForSpawn(reportDaemon)
  const held = await waitFor(reportDaemon, () => readCalls(fixture), (seen) => seen.some((call) =>
    call.args[0] === 'agent' && call.args[1] === 'get' && call.args[2] === 'nova' && call.screen === 'person is typing',
  ), 'daemon report-back poll while the chat turn is active')
  expect(held.some((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === 'nova')).toBe(false)
  await stopDaemon(reportDaemon)
  // Count only the polls the restarted daemon makes: the stopped one left its own behind.
  const callsBeforeRestart = (await readCalls(fixture)).length
  const restartedDaemon = spawnDaemon(fixture)
  fixture.children.push(restartedDaemon)
  await waitForSpawn(restartedDaemon)
  const restored = await waitFor(restartedDaemon, () => readCalls(fixture), (seen) => seen.slice(callsBeforeRestart).some((call) =>
    call.args[0] === 'agent' && call.args[1] === 'get' && call.args[2] === 'nova' && call.screen === 'person is typing',
  ), 'daemon restart while the chat turn is active')
  expect(restored.some((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === 'nova')).toBe(false)
  await replaceFile(fixture.paneScreen, 'turn ended; chat is idle')
  const delivered = await waitFor(restartedDaemon, () => readCalls(fixture), (seen) =>
    seen.some((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === 'nova'),
  'daemon report-back after the chat turn ends')
  const idleTurnRead = delivered.findIndex((call) => call.args[0] === 'agent' && call.args[1] === 'get' && call.args[2] === 'nova' && call.screen === 'turn ended; chat is idle')
  const chatPrompts = delivered.filter((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === 'nova')
  expect(idleTurnRead).toBeGreaterThanOrEqual(0)
  expect(chatPrompts).toEqual([expect.objectContaining({
    args: ['agent', 'prompt', 'nova', expect.stringContaining('blocked task')],
  })])
  expect(delivered.findIndex((call) => call.args[0] === 'agent' && call.args[1] === 'prompt' && call.args[2] === 'nova')).toBeGreaterThan(idleTurnRead)
  await stopDaemon(restartedDaemon)
}

async function seedBlockedReport(fixture: Fixture): Promise<void> {
  const session = await boot(
    ['--config', fixture.folder, '--lane', 'night', '--run', fixture.run],
    { ...process.env, HOME: fixture.home, XDG_STATE_HOME: fixture.state },
  )
  try {
    const fault = await session.log.append({
      kind: 'fault.raised', at: session.now,
      fault: { kind: 'agent-blocked', agent: taskId(fixture.task), detail: 'task needs a person', dialog: 'Please review the task.' },
    })
    await session.log.append({
      kind: 'phase.entered', at: session.now, from: session.state.phase, phase: 'escalating',
      origin: { kind: 'core', rule: ruleId('daemon-finish-work') }, causedBy: fault.id,
    })
  } finally {
    await session.close()
  }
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
      FAKE_HERDR_SCREEN: fixture.paneScreen,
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
  timeoutMs = waitBoundMs,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let value = await read()
  while (Date.now() < deadline && !ready(value) && !hasExited(child)) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
  }
  if (!ready(value) && hasExited(child)) {
    // The daemon may have written its last record just before it exited.
    value = await read()
    if (!ready(value)) throw new Error(`Daemon exited (code ${String(child.exitCode)}, signal ${String(child.signalCode)}) while waiting for ${description}`)
  }
  if (!ready(value)) throw new Error(`Timed out waiting for ${description}`)
  return value
}

function hasExited(child: ReturnType<typeof spawn>): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** Swap the file in whole, so a fake Herdr call never reads it half written. */
async function replaceFile(path: string, text: string): Promise<void> {
  const next = `${path}.next`
  await writeFile(next, text)
  await rename(next, path)
}

async function readEvents(fixture: Fixture): Promise<LogEvent[]> {
  const text = await readFile(fixture.eventLog, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogEvent)
}

async function readCalls(fixture: Fixture): Promise<HerdrCall[]> {
  const text = await readFile(fixture.fakeCalls, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as HerdrCall)
}

/**
 * Callers stop a daemon only after it has made a recorded call, so its signal handlers exist.
 * Wait for the exit event itself; closing the run takes as long as the host lets it.
 */
async function stopDaemon(child: ReturnType<typeof spawn>): Promise<void> {
  if (hasExited(child)) return
  const exited = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Daemon did not stop')), waitBoundMs)
    child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  child.kill('SIGTERM')
  await exited
}

async function cleanup(fixture: Fixture): Promise<void> {
  for (const child of fixture.children) {
    if (!hasExited(child)) {
      child.kill('SIGKILL')
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }
  }
  await rm(fixture.scratch, { recursive: true, force: true })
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
