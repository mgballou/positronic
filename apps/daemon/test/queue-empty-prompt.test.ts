import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import {
  EMPTY_RUN_STATE, absPath, costPerPoint, dollars, instant, lockId, mins, paneId, percent, ruleId, runId, taskId, zone,
} from '../../../packages/deciding/src/index.js'
import type { RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'
import { PLAIN_FINDING, queueEmptySlots } from '../src/desk-prompts.js'
import { boot } from '../src/main.js'
import type { BootDependencies, DaemonSession } from '../src/main.js'
import { runSession } from '../src/run-loop.js'

/**
 * The daemon decides `wake queue-empty` on a refilling lane that has nothing startable,
 * and used to do nothing with it. These tests boot the real daemon (`boot`), run its real poll loop
 * (`runSession`) over a lane whose queue holds only held rows, and put a fake `herdr` on PATH that
 * records what the desk is sent. Every wait ends on a log event or a tick the loop has made.
 */

type LogEvent = Record<string, unknown> & { readonly kind: string }

type Fixture = {
  readonly scratch: string
  readonly home: string
  readonly folder: string
  readonly state: string
  readonly work: string
  readonly control: string
  readonly eventLog: string
  readonly calls: string
  readonly failOnce: string
  readonly run: string
  readonly args: readonly ['--config', string, '--lane', 'night', '--run', string]
  readonly env: Readonly<Record<string, string>>
  readonly dependencies: BootDependencies
}

const LANE = 'night'
const waitBoundMs = Number(process.env['QE_WAIT_MS'] ?? 90_000)
const testBoundMs = 180_000

let fixture: Fixture | undefined
const running: { readonly stop: () => Promise<unknown> }[] = []

beforeEach(() => { fixture = undefined })
afterEach(async () => {
  for (const daemon of running.splice(0)) await daemon.stop().catch(() => undefined)
  vi.unstubAllEnvs()
  if (fixture !== undefined) await rm(fixture.scratch, { recursive: true, force: true })
})

async function makeFixture(): Promise<Fixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-queue-empty-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const work = join(scratch, 'work')
  const bin = join(scratch, 'bin')
  const calls = join(scratch, 'herdr-calls.jsonl')
  const failOnce = join(scratch, 'herdr-fail-once')
  const run = 'queue-empty-run'
  const instanceState = join(state, 'positronic', 'nova')
  const control = join(instanceState, 'control')
  await Promise.all([home, folder, work, bin, control, join(instanceState, 'sentinels')]
    .map((path) => mkdir(path, { recursive: true })))
  // A refilling lane that opened an hour ago and closes in three, on the real clock: the run neither
  // ends nor stops refilling while the test runs. A clock pinned to noon put the daemon hours ahead
  // of the files it reads before midday, so it took every fresh file for a stalled task and failed.
  const opened = Date.now() - 60 * 60_000, closes = Date.now() + 3 * 60 * 60_000
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: LANE, at: clockTime(opened), until: clockTime(closes), on: true, refill: true })
  await writeConfig(config)

  const script = join(scratch, 'fake-herdr.ts')
  await writeFile(script, fakeHerdrSource)
  await writeFile(join(bin, 'herdr'),
    `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'node_modules/tsx/dist/cli.mjs')}" "${script}" "$@"\n`)
  await chmod(join(bin, 'herdr'), 0o755)
  vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`)
  vi.stubEnv('FAKE_HERDR_CALLS', calls)
  vi.stubEnv('FAKE_HERDR_FAIL_ONCE', failOnce)

  fixture = {
    scratch, home, folder, state, work, control, calls, failOnce, run,
    eventLog: join(instanceState, 'runs', run, 'log.jsonl'),
    args: ['--config', folder, '--lane', LANE, '--run', run],
    env: { ...process.env as Record<string, string>, HOME: home, XDG_STATE_HOME: state },
    dependencies: {
      now: () => Date.now(),
      probeHarness: async () => undefined,
      // Under the floor for any row that declares a large output.
      measureDisk: async () => 1n,
      // One open pull request on the path the path-held row writes.
      pullRequests: async () => [{ number: 7, branch: 'someone-elses-work', files: ['src/a.ts'] }],
    },
  }
  return fixture
}

/** Seed a finished row and the work remaining behind it. */
async function seedQueue(f: Fixture, remaining: 'held' | 'blocked' | 'empty' = 'held', verdict?: 'FAIL'): Promise<void> {
  const origin = { kind: 'human', via: 'cli' }
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    kind: 'add', runId: f.run, origin,
    task: { id, budget: 1, minutes: 5, lock: null, cwd: f.work, brief: `Do ${id}.`, ...extra },
  })
  await writeFile(join(f.control, '001-add-done.json'), JSON.stringify(row('done-row')))
  if (remaining === 'held') {
    await writeFile(join(f.control, '002-add-big.json'), JSON.stringify(row('big-output-row', { largeOutput: true })))
    await writeFile(join(f.control, '003-add-paths.json'), JSON.stringify(row('paths-row', { paths: ['src/a.ts'] })))
  } else if (remaining === 'blocked') {
    await writeFile(join(f.control, '002-add-deploy.json'), JSON.stringify(row('deploy', {
      preconditions: [{ kind: 'after-pass', tasks: ['done-row'] }],
    })))
  }
  // The run already started that row, so its sentinel finishes it rather than leaving it to start.
  const prepared = await boot(f.args, f.env, f.dependencies)
  if ('reason' in prepared) throw new Error('the run was already claimed')
  try {
    await prepared.readInputs()
    await prepared.log.append({
      at: instant(f.dependencies.now!()), kind: 'task.started', task: taskId('done-row'), pane: paneId('pane-done-row'),
      model: null, effort: null, origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
    })
  } finally {
    await prepared.close()
  }
  // The sentinel's finish time must be newer than task.started; older sentinels are stale and ignored.
  const sentinel = join(f.state, 'positronic', 'nova', 'sentinels', 'done-row.json')
  const finishedAt = new Date(f.dependencies.now!() + 1_000)
  await writeFile(sentinel, JSON.stringify({
    task: 'done-row', finished_at: finishedAt.toISOString(), elapsed_minutes: 1, status: 'done',
    verdict, outcome: 'Finished before the queue ran dry.', next: null,
    checks: [{ kind: 'self-check', name: 'inspect the produced file', result: 'passed', evidence: 'Read the produced file.' }],
    produced: [{ kind: 'finding', title: 'Deliverable', path: 'deliverable.md', lead: 'Verified.' }],
  }))
  // The daemon compares the file's own time, and the file clock can lag Date.now() by a few milliseconds.
  await utimes(sentinel, finishedAt, finishedAt)
  await writeFile(join(f.work, 'deliverable.md'), 'verified output\n')
}

type Daemon = {
  /** Ticks the poll loop has made since this daemon started. */
  readonly ticks: () => number
  readonly session: DaemonSession
  readonly stop: () => Promise<'ended' | 'signalled' | 'failed'>
}

/** Boot the daemon and run its poll loop, counting each pass through `nextDecision`. */
async function startDaemon(f: Fixture): Promise<Daemon> {
  const booted = await boot(f.args, f.env, f.dependencies)
  if ('reason' in booted) throw new Error(`the daemon did not boot: ${booted.reason}`)
  let ticks = 0
  const counted: DaemonSession = Object.create(booted, {
    nextDecision: { value: async () => { ticks += 1; return booted.nextDecision() } },
  }) as DaemonSession
  const abort = new AbortController()
  const ended = runSession(counted, { signal: abort.signal })
  const daemon: Daemon = {
    ticks: () => ticks,
    session: booted,
    stop: async () => { abort.abort(); return ended },
  }
  running.push(daemon)
  return daemon
}

/** A local wall-clock time as a lane writes it, `HH:MM`. */
const clockTime = (at: number): string => {
  const time = new Date(at)
  return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`
}

async function events(f: Fixture): Promise<LogEvent[]> {
  const text = await readFile(f.eventLog, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogEvent)
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + waitBoundMs
  let value = await read()
  while (!ready(value)) {
    if (Date.now() > deadline) {
      const seen = fixture === undefined ? [] : await events(fixture)
      throw new Error(`timed out waiting for ${what}; log tail: ${JSON.stringify(seen.slice(-14).map((e) => [e.kind, e["task"] ?? e["prompt"] ?? e["why"] ?? e["phase"] ?? e["fault"]]))}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    value = await read()
  }
  return value
}

const sentOf = (log: readonly LogEvent[], prompt: string) => log.filter((e) => e.kind === 'prompt.sent' && e.prompt === prompt)

/**
 * Queue-empty prompts recorded by the fake Herdr alongside lane wakes and task supervision.
 */
async function deskPrompts(f: Fixture): Promise<{ readonly to: string; readonly body: string }[]> {
  const text = await readFile(f.calls, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
    .flatMap((argv) => {
      const at = argv.indexOf('prompt')
      return argv[at - 1] === 'agent' && at >= 0 ? [{ to: argv[at + 1]!, body: argv[at + 2]! }] : []
    })
    .filter((prompt) => prompt.body.includes(`Run ${f.run} found nothing it can start in `))
}

it('sends one queue-empty prompt naming each held row, keeps to one across a restart, and asks again once an answer lands', async () => {
  const f = await makeFixture()
  await seedQueue(f)
  const first = await startDaemon(f)

  // (b) the send is logged
  const log = await until(() => events(f), (seen) => sentOf(seen, 'queue-empty').length > 0, 'the queue-empty prompt.sent')

  // (a) the desk got one prompt, and its body is built from the run
  const sent = await deskPrompts(f)
  expect(sent).toHaveLength(1)
  const { to, body } = sent[0]!
  // The run pane, not the person's chat.
  expect(to).toBe('nova-runner')
  expect(body).toContain(f.run)
  expect(body).toContain(join(f.folder, 'queue', LANE))
  expect(body).toContain('big-output-row — disk-low')
  expect(body).toContain('paths-row — paths-overlap: pull request #7 is open on the same path')
  expect(body).not.toContain('done-row')
  expect(body).toContain(join(f.control, 'queue-empty.json'))
  expect(body).not.toMatch(/\{[a-zA-Z]+\}/)
  expect(sentOf(log, 'queue-empty')[0]).toMatchObject({ kind: 'prompt.sent', prompt: 'queue-empty', to: 'nova-runner' })

  // (c) a restart over the same run log sends nothing further while the ask is unanswered
  await first.stop()
  const second = await startDaemon(f)
  const resumedAt = second.ticks()
  await until(async () => second.ticks(), (ticks) => ticks >= resumedAt + 3, 'three ticks after the restart')
  expect(await deskPrompts(f)).toHaveLength(1)
  expect(sentOf(await events(f), 'queue-empty')).toHaveLength(1)

  // (d) a control file that adds a row answers the ask; the run is still dry, so it asks again
  const answer = { kind: 'add', runId: f.run, origin: { kind: 'human', via: 'cli' },
    task: { id: 'added-row', budget: 1, minutes: 5, lock: null, cwd: f.work, brief: 'Do added-row.', largeOutput: true } }
  await writeFile(join(f.control, '004-add-answer.json'), JSON.stringify(answer))
  await until(() => deskPrompts(f), (prompts) => prompts.length >= 2, 'a second queue-empty prompt after the answer')
  const again = await deskPrompts(f)
  expect(again).toHaveLength(2)
  expect(again[1]!.body).toContain('added-row — disk-low')
  const answered = await until(() => events(f), (seen) => sentOf(seen, 'queue-empty').length >= 2, 'the second queue-empty prompt.sent')
  expect(sentOf(answered, 'queue-empty')).toHaveLength(2)
  await second.stop()
}, testBoundMs)

it('records a failed send as prompt.undelivered with the reason and keeps ticking', async () => {
  const f = await makeFixture()
  await seedQueue(f)
  await writeFile(f.failOnce, 'the next herdr agent prompt fails')
  const daemon = await startDaemon(f)

  // (e) the failed send is logged with herdr's own reason
  const log = await until(() => events(f), (seen) => seen.some((e) => e.kind === 'prompt.undelivered'), 'prompt.undelivered')
  const undelivered = log.find((e) => e.kind === 'prompt.undelivered')!
  expect(undelivered).toMatchObject({ prompt: 'queue-empty', to: 'nova-runner' })
  expect(String(undelivered['why'])).toContain('desk pane is gone')
  expect(sentOf(log, 'queue-empty')).toHaveLength(0)

  // the tick did not stop: the decider asks again, the next send lands, and the loop is still running
  const afterFailure = daemon.ticks()
  await until(() => events(f), (seen) => sentOf(seen, 'queue-empty').length > 0, 'the resend after the failure')
  expect(daemon.ticks()).toBeGreaterThan(afterFailure - 1)
  expect((await events(f)).some((e) => e.kind === 'daemon.fault_observed' && String(e['operation']).startsWith('wake'))).toBe(false)
  expect(await daemon.stop()).toBe('signalled')
}, testBoundMs)

it.each([
  { remaining: 'blocked', verdict: 'FAIL' },
  { remaining: 'blocked', verdict: undefined },
  { remaining: 'empty', verdict: 'FAIL' },
] as const)('keeps refilling without pools with $remaining rows and verdict $verdict', async ({ remaining, verdict }) => {
  const f = await makeFixture()
  await seedQueue(f, remaining, verdict)
  const session = await boot(f.args, f.env, f.dependencies)
  if ('reason' in session) throw new Error(`the daemon did not boot: ${session.reason}`)
  try {
    const decisions = []
    for (let tick = 0; tick < 6; tick += 1) {
      await session.readInputs()
      await session.observeTasks()
      const decision = await session.nextDecision()
      decisions.push(decision)
      await session.dispatch(decision)
    }
    expect(session.state.pools).toBeUndefined()
    expect((await events(f)).some((event) => event.kind === 'sentinel.seen' && event['task'] === 'done-row')).toBe(true)
    expect(decisions.slice(-3).map((decision) => decision.phase)).toEqual(['feed-queue', 'feed-queue', 'feed-queue'])
    const commands = decisions.flatMap((decision) => decision.commands)
    expect(commands).toContainEqual({ kind: 'wake', prompt: 'queue-empty' })
    expect(commands.filter((command) => ['publish', 'build-recap', 'start-task'].includes(command.kind))).toEqual([])
  } finally {
    await session.close()
  }
}, testBoundMs)

const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: instant(1_800_000_000_000),
  concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
}
const row = (id: string): Task => ({
  id: taskId(id), budget: dollars(1), minutes: mins(5), lock: lockId('repo'), brief: `Do ${id}.`, cwd: absPath('/tmp/work'),
})
const context = { folder: '/instance', lane: LANE, controlDir: '/state/control' }

it('fills every slot queue-empty needs: held rows by id and reason, the plain sentence when none is held, "not measured" for the rest', () => {
  const base: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('unit-run'), queue: [row('disk-row'), row('path-row'), row('later-row')] }
  const held: RunState = {
    ...base,
    heldRows: [
      { task: taskId('disk-row'), cwd: '/tmp/work', file: '/tmp/work', why: 'disk-low' },
      { task: taskId('path-row'), cwd: '/tmp/work', file: '/tmp/work', why: 'paths-overlap: pull request #7 is open on the same path' },
    ],
  }
  const slots = queueEmptySlots(held, context, 'fallback-run')
  expect(Object.keys(slots).sort()).toEqual([...promptFor('queue-empty').needs].sort())
  expect(slots['finding']).toContain('disk-row — disk-low')
  expect(slots['finding']).toContain('path-row — paths-overlap: pull request #7 is open on the same path')
  expect(slots['finding']).not.toContain('later-row')
  expect(slots['finding']).not.toBe(PLAIN_FINDING)
  expect(slots).toMatchObject({
    runId: 'unit-run', queuePath: '/instance/queue/night', answerPath: '/state/control/queue-empty.json',
    promptId: 'queue-empty', until: new Date(1_800_000_000_000).toISOString(),
    week: expect.stringContaining('not measured'), weekCap: expect.stringContaining('not measured'),
    windowLeft: expect.stringContaining('not measured'), pools: expect.stringContaining('not measured'),
  })
  expect(render(promptFor('queue-empty'), slots).body).not.toMatch(/\{[a-zA-Z]+\}/)

  // A hold on a row that has since started names nothing, and with no hold left the sentence is the plain one.
  const started: RunState = { ...held, started: [taskId('disk-row'), taskId('path-row')] }
  expect(queueEmptySlots(started, context, 'fallback-run')['finding']).toBe(PLAIN_FINDING)
  expect(queueEmptySlots(base, context, 'fallback-run')['finding']).toBe(PLAIN_FINDING)
  expect(queueEmptySlots({ ...base, runId: null, deadline: null }, context, 'fallback-run')).toMatchObject({
    runId: 'fallback-run', until: expect.stringContaining('no cutoff'),
  })
})

const fakeHerdrSource = `
import { appendFile, unlink } from 'node:fs/promises'

async function main(): Promise<void> {
  const callsPath = process.env['FAKE_HERDR_CALLS']
  const failOnce = process.env['FAKE_HERDR_FAIL_ONCE']
  if (callsPath === undefined || failOnce === undefined) throw new Error('fake herdr paths are required')
  const argv = process.argv.slice(2)
  const args = argv[0] === '--session' ? argv.slice(2) : argv
  await appendFile(callsPath, JSON.stringify(args) + '\\n')
  // The lane's wake goes out first on every run; the failure is meant for the queue-empty send.
  if (args[0] === 'agent' && args[1] === 'prompt' && !String(args[3]).includes('Start the run for this lane')) {
    const failing = await unlink(failOnce).then(() => true, () => false)
    if (failing) { process.stderr.write('desk pane is gone\\n'); process.exit(1) }
  }
  process.stdout.write(args[0] === 'pane' && args[1] === 'list' ? '{"result":{"panes":[{"pane_id":"pane-done-row"}]}}' : '{}')
}

void main()
`
