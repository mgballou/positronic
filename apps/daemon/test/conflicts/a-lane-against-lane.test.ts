/**
 * Conflict row A, lane-end half: a window's end stops its run, and the stopped
 * run drains and releases its claims beside the next window's run. This is not
 * the boot half of the rule (a scheduled lane stopping another lane's run),
 * which `apps/daemon/test/admission.test.ts` guards; here one lane's
 * two windows run in one scheduler.
 *
 * Runs the real weekly scheduler entry (`positronic schedule run --folder
 * <instance> --lane daily`, `apps/cli/src/bin.ts` under tsx) on the wall clock
 * with its own one-second polling. The template holds two back-to-back
 * windows on one lane. Window 1's task keeps working past its cutoff; the
 * test then lets that task finish and watches window 1's run drain beside
 * window 2's run.
 *
 * Fixtures, not production: Herdr and the agents in its panes are a fake
 * `herdr` script first on PATH that records every argv. The fake agent
 * reports `working` until the test writes the control file `finished.json`;
 * then, on its next pane read, it writes the done sentinel a real agent would
 * write and reports `done`. `gh` and `powershell.exe` are stubs too. HOME and
 * XDG directories are scratch; no real Herdr, agent, GitHub or Windows host
 * is reached.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { WeeklyScheduleSchema } from '../../../../packages/records/src/index.js'
import { weeklyStateFile, weeklyTemplateFile } from '../../../../packages/runtime/src/weekly-files.js'
import type { WeeklyState } from '../../../../packages/runtime/src/weekly-files.js'
import { runClaimResource } from '../../src/claim.js'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const cliBin = join(repo, 'apps/cli/src/bin.ts')
const deviceFixture = join(repo, 'test/fixtures/weekly-device-preload.mjs')

const windowMs = 30_000
const DAY = 24 * 60 * 60 * 1000
const instanceName = 'nova'
const lane = 'daily'

type Call = { readonly argv: readonly string[]; readonly at: number }
type LoggedEvent = { readonly kind: string; readonly [key: string]: unknown }

/** Fixture Herdr: one pane per workspace, and an agent that works until `finished.json` names it. */
const fakeHerdrSource = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const raw = process.argv.slice(2)
const argv = raw[0] === '--session' ? raw.slice(2) : raw
const dir = process.env.A_FAKE_DIR
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({ argv, at: Date.now() }) + '\n')
const out = (value) => process.stdout.write(JSON.stringify(value))
const read = (file, fallback) => { try { return JSON.parse(readFileSync(join(dir, file), 'utf8')) } catch { return fallback } }
const names = read('panes.json', [])
const finished = read('finished.json', [])
const closed = read('closed.json', [])
const open = names.filter((name) => !closed.includes(name))
const nameOf = (id) => String(id ?? '').replace(/^pane-/, '')
const [area, action, ...rest] = argv
if (area === 'workspace' && action === 'create') {
  const name = rest[rest.indexOf('--label') + 1]
  names.push(name)
  writeFileSync(join(dir, 'panes.json'), JSON.stringify(names))
  out({ result: { root_pane: { pane_id: 'pane-' + name }, workspace: { workspace_id: 'ws-' + name } } })
} else if (area === 'agent' && action === 'list') {
  out({ result: { agents: open.map((name) => ({ name, pane_id: 'pane-' + name })) } })
} else if (area === 'pane' && action === 'list') {
  out({ result: { panes: open.map((name) => ({ pane_id: 'pane-' + name })) } })
} else if (area === 'pane' && action === 'read') {
  const name = nameOf(rest[0])
  const sentinel = join(process.env.A_FAKE_SENTINELS, name + '.json')
  if (finished.includes(name) && !existsSync(sentinel)) {
    mkdirSync(process.env.A_FAKE_SENTINELS, { recursive: true })
    writeFileSync(sentinel, JSON.stringify({
      task: name, finished_at: new Date().toISOString(), elapsed_minutes: 0, status: 'done',
      outcome: 'Fixture agent finished.', next: null, produced: [],
      checks: [{ kind: 'self-check', name: 'fixture finish', result: 'passed', evidence: 'test wrote finished.json' }],
    }) + '\n')
  }
  out({ result: { text: 'Working on the assigned task.' } })
} else if (area === 'agent' && action === 'get') {
  const name = nameOf(rest[0])
  out({ result: closed.includes(name) ? {} : { agent: { agent_status: finished.includes(name) ? 'done' : 'working', pane_id: 'pane-' + name } } })
} else if (area === 'pane' && action === 'close') {
  closed.push(nameOf(rest[0]))
  writeFileSync(join(dir, 'closed.json'), JSON.stringify(closed))
  out({ result: {} })
} else {
  out({})
}
`

/** The lane claim name `apps/daemon/src/claim.ts` derives for a titled run's `claimLane`. */
const laneLock = (key: string): string =>
  `daemon-lane-${createHash('sha256').update(JSON.stringify([instanceName, `${lane}/${key}`])).digest('hex')}`
const runLock = (key: string): string => runClaimResource(instanceName, `weekly-${lane}-${key}`)

async function prepare(scratch: string) {
  const folder = join(scratch, 'instance'), home = join(scratch, 'home'), bin = join(scratch, 'bin')
  const fake = join(scratch, 'fake'), state = join(scratch, 'state')
  await Promise.all([folder, home, bin, fake, state].map(dir => mkdir(dir, { recursive: true })))
  const answers = [instanceName, folder, 'claude', '', `${lane}@00:00-23:59`]
  const config = await questions(async () => answers.shift()!, home)
  config.pools = { claude: { concurrency: 6 } }
  config.lanes[0]!.weekly = { template: join(scratch, 'weekly.json'), queue: join(scratch, 'queue.json') }
  await writeConfig(config)

  const script = join(scratch, 'fake-herdr.mjs')
  await writeFile(script, fakeHerdrSource)
  await writeFile(join(bin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> "${join(fake, 'gh.log')}"\nprintf '[]\\n'\n`)
  await writeFile(join(bin, 'powershell.exe'), `#!/bin/sh\nprintf '16777216\\n'\n`)
  for (const tool of ['herdr', 'gh', 'powershell.exe']) await chmod(join(bin, tool), 0o755)

  // Both windows sit inside one UTC day so each has a plain `at`/`until`.
  let start = Math.ceil(Date.now() / 1000) * 1000 + 10_000
  if (Math.floor(start / DAY) !== Math.floor((start + 2 * windowMs + 5_000) / DAY)) start = (Math.floor(start / DAY) + 1) * DAY + 5_000
  const clock = (at: number) => new Date(at).toISOString().slice(11, 19)
  const day = new Date(start).getUTCDay()
  await weeklyTemplateFile.write(config.lanes[0]!.weekly!.template, WeeklyScheduleSchema.parse({
    version: 1, zone: 'UTC', workTypes: ['unity', 'code'],
    gpuProbe: [process.execPath, '-e', 'console.log("0, 0")'], offload: [process.execPath, '-e', 'process.exit(97)'],
    windowsMemoryExecutable: join(bin, 'powershell.exe'),
    gates: { memoryFreeGB: 0.001, diskFreeGB: 0.001, loadHigh: 100000, swapWindowMs: 100, swapPagesPerSecond: 1000000000 },
    runs: [
      { id: 'lab', title: 'Unity lab', days: [day], at: clock(start), until: clock(start + windowMs), workTypes: ['unity'] },
      { id: 'code', title: 'Code', days: [day], at: clock(start + windowMs), until: clock(start + 2 * windowMs), workTypes: ['code'] },
    ],
  }))
  for (const type of ['unity', 'code']) await mkdir(join(scratch, type))
  // A clean repository lets pane cleanup reach Herdr once the finished row's pane is idle.
  await new Promise<void>((resolve, reject) => spawn('git', ['init', '-q', join(scratch, 'unity')], { stdio: 'ignore' })
    .once('exit', code => code === 0 ? resolve() : reject(new Error(`git init exited ${String(code)}`))))
  await writeFile(config.lanes[0]!.weekly!.queue, JSON.stringify({ rows: ['unity', 'code'].map(type => ({
    id: `${type}-row`, workType: type, cwd: join(scratch, type), lock: null, budget: 1, minutes: 10, planMinutes: 0.01, // fits these windows of seconds
    brief: 'Lane-against-lane proof: fake terminal only.', agent: { kind: 'claude', pool: 'claude' },
  })) }))
  return { folder, home, bin, fake, state, start }
}

async function lines<T>(path: string): Promise<T[]> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line) as T)
}

/** Start the real scheduler entry on a scratch machine and read back what it and the fake Herdr wrote. */
async function scheduler(scratch: string) {
  const { folder, home, bin, fake, state, start } = await prepare(scratch)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(HERDR|TMUX|ZELLIJ|STY$|WEZTERM|KITTY|CLAUDE|CODEX|ANTHROPIC|OPENAI|POSITRONIC|GH_|GITHUB|XDG_)/.test(key)) env[key] = value
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', deviceFixture, cliBin, 'schedule', 'run', '--folder', folder, '--lane', lane], {
    cwd: repo,
    env: { ...env, HOME: home, XDG_CONFIG_HOME: join(scratch, 'config'), XDG_STATE_HOME: state,
      XDG_CACHE_HOME: join(scratch, 'cache'), XDG_DATA_HOME: join(scratch, 'data'),
      XDG_RUNTIME_DIR: join(scratch, 'xdg-runtime'), CODEX_HOME: join(scratch, 'codex-home'), GIT_CEILING_DIRECTORIES: scratch, PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      A_FAKE_DIR: fake, A_FAKE_SENTINELS: join(state, 'positronic', instanceName, 'sentinels') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const io = { output: '' }
  child.stdout.on('data', data => { io.output += String(data) })
  child.stderr.on('data', data => { io.output += String(data) })
  const statePath = join(state, 'positronic', instanceName, 'schedule', lane, 'state.json')
  const locks = join(state, 'positronic', 'machine', 'locks')
  const calls = () => lines<Call>(join(fake, 'calls.jsonl'))
  return {
    child, io, start,
    finish: (task: string) => writeFile(join(fake, 'finished.json'), JSON.stringify([task])),
    snapshot: async () => (await weeklyStateFile.read(statePath))!,
    runLog: (key: string) => lines<LoggedEvent>(join(state, 'positronic', instanceName, 'runs', `weekly-${lane}-${key}`, 'log.jsonl')),
    held: (name: string) => access(join(locks, 'resources', `${name}.json`)).then(() => true, () => false),
    calls,
    launched: async () => (await calls()).filter(call => call.argv[0] === 'workspace' && call.argv[1] === 'create')
      .map(call => ({ name: call.argv[call.argv.indexOf('--label') + 1], at: call.at })),
    waitFor: async (what: string, until: number, done: (snapshot: WeeklyState | null) => Promise<boolean>): Promise<WeeklyState> => {
      while (Date.now() < until) {
        if (child.exitCode !== null) throw new Error(`Scheduler exited while waiting for ${what}: ${io.output}`)
        const snapshot = await weeklyStateFile.read(statePath)
        if (await done(snapshot)) return snapshot!
        await delay(200)
      }
      throw new Error(`Timed out waiting for ${what}. Scheduler output: ${io.output}; state: ${JSON.stringify(await weeklyStateFile.read(statePath))}`)
    },
  }
}
type Scheduler = Awaited<ReturnType<typeof scheduler>>

/** Window 1 ended while its task works: stopped, not ended, and window 2 runs beside it on fresh claims. */
async function provesNextWindowStartsBeside(s: Scheduler): Promise<{ firstKey: string; secondKey: string }> {
  const { start } = s
  await s.waitFor('window 2 to start beside window 1', start + 2 * windowMs - 5_000, async snapshot =>
    snapshot?.runs.length === 2 && snapshot.runs[0]!.ended && (await s.launched()).some(row => row.name === 'code-row'))
  // Several more one-second ticks: the ended run must stay open while its task runs.
  await delay(3_500)
  const snapshot = await s.snapshot()
  expect(Date.now()).toBeLessThan(start + 2 * windowMs)
  const [first, second] = snapshot.runs
  expect(snapshot.runs.map(run => run.occurrence.title)).toEqual(['Unity lab', 'Code'])
  const firstKey = first!.occurrence.key, secondKey = second!.occurrence.key
  expect(firstKey).not.toBe(secondKey)
  expect(first).toMatchObject({ ended: true, closed: false, stopped: null })
  expect(second).toMatchObject({ ended: false, closed: false })
  expect(snapshot.history).toContainEqual(expect.objectContaining({ run: firstKey, action: 'ended', reason: 'window-ended' }))
  expect(snapshot.running.map(row => row.id).sort()).toEqual(['code-row', 'unity-row'])

  const firstEvents = await s.runLog(firstKey)
  const stoppedAt = firstEvents.findIndex(event => event.kind === 'run.stopped')
  expect(stoppedAt).toBeGreaterThan(-1)
  expect(firstEvents[stoppedAt]).toMatchObject({ origin: { kind: 'schedule' } })
  expect(firstEvents.filter(event => event.kind === 'run.stopped')).toHaveLength(1)
  expect(firstEvents.some(event => event.kind === 'run.ended')).toBe(false)
  expect(firstEvents.filter(event => event.kind === 'task.started').map(event => event.task)).toEqual(['unity-row'])
  // Nothing new starts in the stopped run; its running task is left alone.
  expect(firstEvents.slice(stoppedAt).filter(event => event.kind === 'task.starting' || event.kind === 'task.started' ||
    event.kind === 'task.abandoned' || event.kind === 'sentinel.seen')).toEqual([])

  const secondEvents = await s.runLog(secondKey)
  expect(firstEvents.find(event => event.kind === 'run.claimed')).toMatchObject({ runId: `weekly-${lane}-${firstKey}`, title: 'Unity lab' })
  expect(secondEvents.find(event => event.kind === 'run.claimed')).toMatchObject({ runId: `weekly-${lane}-${secondKey}`, title: 'Code' })
  expect(secondEvents.filter(event => event.kind === 'task.started').map(event => event.task)).toEqual(['code-row'])
  expect(secondEvents.some(event => event.kind === 'run.stopped' || event.kind === 'run.ended')).toBe(false)

  const launches = await s.launched()
  expect(launches.map(row => row.name)).toEqual(['unity-row', 'code-row'])
  expect(launches[0]!.at).toBeGreaterThanOrEqual(start)
  expect(launches[0]!.at).toBeLessThan(start + windowMs)
  expect(launches[1]!.at).toBeGreaterThanOrEqual(start + windowMs)
  expect(launches[1]!.at).toBeLessThan(start + 2 * windowMs)

  // Each run holds its own lane and run claim; window 2 took fresh ones.
  const names = [laneLock(firstKey), runLock(firstKey), laneLock(secondKey), runLock(secondKey)]
  expect(new Set(names).size).toBe(4)
  for (const name of names) expect(await s.held(name)).toBe(true)
  return { firstKey, secondKey }
}

/** Once window 1's task finishes, its run ends once, closes and frees its claims; window 2 keeps its own. */
async function provesStoppedRunDrains(s: Scheduler, firstKey: string, secondKey: string): Promise<void> {
  const { start } = s
  await s.finish('unity-row')
  const snapshot = await s.waitFor('window 1 to drain', start + 2 * windowMs - 1_000, async state => state?.runs[0]?.closed === true)
  expect(Date.now()).toBeLessThan(start + 2 * windowMs)
  expect(snapshot.runs.map(run => [run.occurrence.key, run.ended, run.closed])).toEqual([[firstKey, true, true], [secondKey, false, false]])
  expect(snapshot.running.map(row => row.id)).toEqual(['code-row'])

  const drained = await s.runLog(firstKey)
  const ended = drained.filter(event => event.kind === 'run.ended')
  expect(ended).toHaveLength(1)
  expect(ended[0]).toMatchObject({ outcome: 'deadline-passed', origin: { kind: 'schedule' } })
  expect(drained.findIndex(event => event.kind === 'sentinel.seen' && event.task === 'unity-row'))
    .toBeLessThan(drained.findIndex(event => event.kind === 'run.ended'))
  expect(drained.filter(event => event.kind === 'run.stopped')).toHaveLength(1)

  // The controller saves `closed` before the session releases its claims, so allow the release a moment.
  for (const until = Date.now() + 10_000; Date.now() < until && ((await s.held(laneLock(firstKey))) || (await s.held(runLock(firstKey))));) await delay(100)
  expect(await s.held(laneLock(firstKey))).toBe(false)
  expect(await s.held(runLock(firstKey))).toBe(false)
  expect(await s.held(laneLock(secondKey))).toBe(true)
  expect(await s.held(runLock(secondKey))).toBe(true)

  const closes = (await s.calls()).filter(call => call.argv[0] === 'pane' && call.argv[1] === 'close').map(call => call.argv[2])
  expect(closes).toEqual(['pane-unity-row'])

  // A few more ticks append no second end and leave window 2 running.
  await delay(2_500)
  expect((await s.runLog(firstKey)).filter(event => event.kind === 'run.ended')).toHaveLength(1)
  expect((await s.runLog(secondKey)).some(event => event.kind === 'run.stopped' || event.kind === 'run.ended')).toBe(false)
  expect((await s.launched()).map(row => row.name)).toEqual(['unity-row', 'code-row'])
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  child.kill('SIGTERM')
  await Promise.race([exited, delay(10_000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

it('lets the next window start beside a run that did not end, then drains that run once its work finishes', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-conflict-a-'))
  let child: ChildProcess | undefined
  try {
    const s = await scheduler(scratch)
    child = s.child
    const { firstKey, secondKey } = await provesNextWindowStartsBeside(s)
    await provesStoppedRunDrains(s, firstKey, secondKey)
    await stop(s.child)
    expect(s.io.output).toContain('Weekly scheduler stopped; running agents preserved.')
  } finally {
    if (child !== undefined) await stop(child)
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 240_000)
