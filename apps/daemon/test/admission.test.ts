import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

import { dollars, duration, instant, taskId } from '../../../packages/deciding/src/index.js'
import type { EventDraft, Task } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { admitStart, observeDisk } from '../src/admission.js'
import type { PoolAdmission } from '../src/admission.js'
import { boot } from '../src/main.js'
import type { BootResult, DaemonSession } from '../src/main.js'

const task = (id: string, model = 'sonnet-4'): Task => ({
  id: taskId(id),
  budget: dollars(10),
  minutes: duration(30),
  lock: null,
  brief: 'implement the requested change',
  agent: { model },
})

const eventLog = (): EventLog & { readonly drafts: EventDraft[] } => {
  const drafts: EventDraft[] = []
  return {
    drafts,
    async events() { return [] },
    async append(draft) {
      drafts.push(draft)
      return { ...draft, id: `event-${drafts.length}` as never }
    },
    async replay(state) { return state },
  }
}

it('records a refusal and does not start work when the pool reading is stale', async () => {
  const log = eventLog()
  const result = await admitStart({
    task: task('stale-reading'),
    family: 'sonnet',
    poolAdmissions: [{ pool: 'codex', concurrency: 2, reading: { kind: 'reading', percent: 10, readAt: instant(0) }, ceilingPct: 95 }],
    active: [],
    familyLimit: 1,
    now: instant(15 * 60_000 + 1),
    causedBy: null,
  }, log)

  expect(result).toEqual({ kind: 'refused', why: 'pool-reading-stale' })
  expect(log.drafts).toHaveLength(1)
  expect(log.drafts[0]).toMatchObject({
    kind: 'queue.rowRefused',
    row: 'stale-reading',
    why: 'pool-reading-stale',
  })
})

it('says which pool, limit and window refused a row, and says so again only when that changes', async () => {
  const log = eventLog()
  const events = async () => log.drafts as never
  const at = (reading: object) => admitStart({
    task: task('held-row'), family: 'sonnet', active: [], familyLimit: 2, now: instant(10_000), causedBy: null, priorEvents: events,
    poolAdmissions: [{ ...room, reading: reading as never }],
  }, log)
  const spent = { kind: 'reading', percent: 96, readAt: instant(9_000) }
  await at({ ...spent, window: 'daily' })
  await at({ ...spent, percent: 99, window: 'daily' })
  await at({ ...spent, heldBy: 'five-hour', window: 'session' })
  await at({ kind: 'unavailable', detail: 'windows[0].minutes must be a number' })
  await at({ kind: 'unavailable' })

  const pool = room.pool
  expect(log.drafts.map(({ why, pool, heldBy, window, detail }: Record<string, unknown>) => ({ why, pool, heldBy, window, detail }))).toEqual([
    { why: 'pool-budget-reached', pool, window: 'daily' },
    { why: 'pool-budget-reached', pool, heldBy: 'five-hour', window: 'session' },
    { why: 'pool-reading-unavailable', pool, detail: 'windows[0].minutes must be a number' },
    { why: 'pool-reading-unavailable', pool },
  ])
})

const spentReading = { kind: 'reading', percent: 99, readAt: instant(9_000), heldBy: 'week', window: 'daily' } as const
const spentPool: PoolAdmission = { pool: 'claude', concurrency: 2, ceilingPct: 95, reading: spentReading }
const unavailablePool: PoolAdmission = { ...spentPool, reading: { kind: 'unavailable', detail: 'version must be 1 or 2' } }

it.each<{ field: string; first: PoolAdmission; next: PoolAdmission }>([
  { field: 'pool', first: spentPool, next: { ...spentPool, pool: 'codex' } },
  { field: 'heldBy', first: spentPool, next: { ...spentPool, reading: { ...spentReading, heldBy: 'day-share' } } },
  { field: 'window', first: spentPool, next: { ...spentPool, reading: { ...spentReading, window: 'alternate' } } },
  { field: 'detail', first: unavailablePool, next: { ...spentPool, reading: { kind: 'unavailable', detail: 'windows must list at least one window' } } },
  {
    field: 'reason',
    first: { ...spentPool, reading: { kind: 'unavailable' } },
    next: { ...spentPool, reading: { ...spentReading, readAt: instant(-1_000_000) } },
  },
])('logs a return to a previous refusal after a change in $field', async ({ first, next }) => {
  const log = eventLog()
  const refuse = (pool: PoolAdmission, row = 'held-row') => admitStart({
    task: task(row), family: 'sonnet', active: [], familyLimit: 2, now: instant(10_000), causedBy: null,
    poolAdmissions: [pool], priorEvents: async () => log.drafts as never,
  }, log)

  await refuse(first)
  await refuse(next, 'other-row')
  await refuse(first)
  expect(log.drafts).toHaveLength(2)
  await refuse(next)
  expect(log.drafts).toHaveLength(3)
  await refuse(first)
  expect(log.drafts).toHaveLength(4)
  expect(log.drafts[3]).toEqual(log.drafts[0])
})

it('holds every new row in a limited pool until reset and admits it at reset', async () => {
  const log = eventLog()
  const reset = instant(20_000)
  const input = {
    task: task('after-limit'),
    family: 'sonnet',
    active: [],
    poolAdmissions: [{ ...room, limitedUntil: reset }],
    familyLimit: 2,
    now: instant(19_999),
    causedBy: null,
  }

  expect(await admitStart(input, log)).toEqual({ kind: 'refused', why: 'pool-usage-limited' })
  expect(await admitStart({ ...input, now: reset }, log)).toEqual({ kind: 'admitted' })
})

it.each([
  { label: 'pool', poolLimit: 1, familyLimit: 2, why: 'at-the-pool-cap' },
  { label: 'family', poolLimit: 2, familyLimit: 1, why: 'at-the-family-cap' },
])('records a refusal at the $label capacity limit', async ({ poolLimit, familyLimit, why }) => {
  const log = eventLog()
  const result = await admitStart({
    task: task('capacity-refusal'),
    family: 'sonnet',
    active: [{ poolChain: ['codex'], family: 'sonnet' }],
    poolAdmissions: [{ pool: 'codex', concurrency: poolLimit, reading: { kind: 'reading', percent: 10, readAt: instant(9_000) }, ceilingPct: 95 }],
    familyLimit,
    now: instant(10_000),
    causedBy: null,
  }, log)

  expect(result).toEqual({ kind: 'refused', why })
  expect(log.drafts).toHaveLength(1)
})

it('enforces a parent pool capacity and budget over child pools', async () => {
  const log = eventLog()
  const result = await admitStart({
    task: task('child-pool'),
    family: 'sonnet',
    active: [{ poolChain: ['child', 'parent'], family: 'opus' }],
    poolAdmissions: [
      { pool: 'child', concurrency: 2, reading: { kind: 'not-required' }, ceilingPct: 100 },
      { pool: 'parent', concurrency: 2, reading: { kind: 'reading', percent: 96, readAt: instant(9_000) }, ceilingPct: 95 },
    ],
    familyLimit: 2,
    now: instant(10_000),
    causedBy: null,
  }, log)

  expect(result).toEqual({ kind: 'refused', why: 'pool-budget-reached' })
})

/** A disk observation is an injected number here: no test fills or probes a disk. */
const GIB = 1024n ** 3n
const room = { pool: 'codex', concurrency: 2, reading: { kind: 'reading' as const, percent: 10, readAt: instant(9_000) }, ceilingPct: 95 }
const largeRow = (id: string): Task => ({ ...task(id), largeOutput: true })
const admission = (row: Task, disk?: Parameters<typeof admitStart>[0]['disk']) => ({
  task: row, family: 'sonnet', poolAdmissions: [room], active: [], familyLimit: 2, now: instant(10_000), causedBy: null,
  ...(disk === undefined ? {} : { disk }),
})

it('holds a large-output row one byte under the disk floor without recording a refusal for good', async () => {
  const log = eventLog()
  const held = { kind: 'free' as const, freeBytes: GIB - 1n, requiredBytes: GIB }
  expect(await admitStart(admission(largeRow('film'), held), log)).toEqual({ kind: 'refused', why: 'disk-low' })
  expect(log.drafts).toEqual([]) // the disk gate holds the row with task.held; a refusal row would stay for the run
})

it('admits a large-output row once free space reaches the floor', async () => {
  const log = eventLog()
  expect(await admitStart(admission(largeRow('film'), { kind: 'free', freeBytes: GIB, requiredBytes: GIB }), log)).toEqual({ kind: 'admitted' })
  expect(log.drafts).toEqual([])
})

it('holds a large-output row while the disk probe fails, rather than assume room', async () => {
  const log = eventLog()
  expect(await admitStart(admission(largeRow('film'), { kind: 'unreadable' }), log)).toEqual({ kind: 'refused', why: 'disk-unreadable' })
})

it('never holds an ordinary row on the disk, whatever the observation says', async () => {
  const log = eventLog()
  const none = { kind: 'free' as const, freeBytes: 0n, requiredBytes: GIB }
  expect(await admitStart(admission(task('plain'), none), log)).toEqual({ kind: 'admitted' })
  expect(await admitStart(admission(task('plain'), { kind: 'unreadable' }), log)).toEqual({ kind: 'admitted' })
})

it('measures a directory the row has not made yet on its nearest existing parent', async () => {
  const seen: string[] = []
  const missing = Object.assign(new Error('no such directory'), { code: 'ENOENT' })
  const measure = async (path: string) => { seen.push(path); if (path !== '/work') throw missing; return 9n }
  expect(await observeDisk(measure, '/work/film/out')).toEqual({ kind: 'free', freeBytes: 9n, requiredBytes: GIB })
  expect(seen).toEqual(['/work/film/out', '/work/film', '/work'])
})

it('observes free bytes at the path it is given and reports a failed probe as unreadable', async () => {
  const seen: string[] = []
  expect(await observeDisk(async (path) => { seen.push(path); return 5n }, '/work/film')).toEqual({ kind: 'free', freeBytes: 5n, requiredBytes: GIB })
  expect(seen).toEqual(['/work/film'])
  expect(await observeDisk(async () => { throw new Error('statfs failed') }, '/work/film')).toEqual({ kind: 'unreadable' })
})

/**
 * two lanes whose runs overlap in time. A lane's own boot
 * that finds another lane's own run holding the instance writes it a `stop`
 * and waits; each run takes and releases only its own claims.
 */
async function twoLanes(prefix: string, timed = true) {
  const scratch = await mkdtemp(join(tmpdir(), prefix))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'noon', at: '11:00', until: '14:00', on: true })
  config.lanes.push({ name: 'night', at: '23:00', ...(timed ? { until: '08:00' } : {}), on: true })
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: state }
  const instanceState = join(state, 'positronic', 'nova')
  const locks = () => machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const refusals = async () => ((await readFile(join(instanceState, 'refused.jsonl'), 'utf8').catch(() => '')))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
  const stops = async () => (await readdir(join(instanceState, 'control')).catch(() => [] as string[])).filter((name) => name.endsWith('.json'))
  let clock = new Date(2026, 10, 30, 12, 30).getTime()
  const time = { now: () => clock, set: (at: number) => { clock = at }, advance: (ms: number) => { clock += ms } }
  return { scratch, folder, env, instanceState, locks, refusals, stops, time }
}

type Session = DaemonSession
const live = (result: BootResult): Session => {
  if ('kind' in result) throw new Error(`boot returned ${result.reason}, not a session`)
  return result
}
const holds = async (session: Session) => [await session.laneClaim.heartbeat(), await session.runClaim.heartbeat()]

async function eventually(condition: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const by = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > by) throw new Error(`waited ${String(ms)}ms`)
    await new Promise((done) => setTimeout(done, 20))
  }
}

it('stops an earlier lane\'s own run from the next lane\'s boot, and waits for it to let go of its own claim', async () => {
  const { scratch, folder, env, instanceState, locks, refusals, stops, time } = await twoLanes('positronic-make-way-')
  const sessions: Session[] = []
  try {
    const noon = live(await boot(['--config', folder, '--lane', 'noon'], env, { locks: locks(), now: time.now }))
    sessions.push(noon)
    expect(String(noon.run)).toBe('2026-11-30-noon')

    // 11 PM: noon's run is still live, and the night lane fires over it.
    time.set(new Date(2026, 10, 30, 23, 0).getTime())
    let settled = false
    const night = boot(['--config', folder, '--lane', 'night'], env, {
      locks: locks(), now: time.now, sleep: () => new Promise((done) => setTimeout(done, 20)),
    }).finally(() => { settled = true })
    await eventually(async () => (await stops()).length === 1)
    const [stopName] = await stops()
    expect(JSON.parse(await readFile(join(instanceState, 'control', stopName!), 'utf8'))).toEqual({
      kind: 'control', verb: 'stop', origin: { kind: 'schedule' }, runId: '2026-11-30-noon',
    })

    // While night waits, noon keeps its own claims and night holds none.
    await new Promise((done) => setTimeout(done, 200))
    expect(settled).toBe(false)
    expect(await holds(noon)).toEqual([true, true])

    // Noon takes the stop the ordinary way, then lets go of its own claims.
    const read = await noon.readInputs()
    expect(read.state.stopped).not.toBeNull()
    expect((await noon.log.events()).find((event) => event.kind === 'run.stopped')).toMatchObject({ origin: { kind: 'schedule' } })
    await noon.close()
    sessions.splice(0)

    const started = live(await night)
    sessions.push(started)
    expect(String(started.run)).toBe('2026-11-30-night')
    expect(await holds(started)).toEqual([true, true])
    // The stop named noon; night reads it as another run's and is not stopped by it.
    expect((await started.readInputs()).state.stopped).toBeNull()
    expect(await refusals()).toEqual([])
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)

it.each([{ timed: true, hours: 9 }, { timed: false, hours: 24 }])('refuses after $hours hours when the earlier run never lets go, leaving its claim alone', async ({ timed, hours }) => {
  const { scratch, folder, env, locks, refusals, stops, time } = await twoLanes('positronic-make-way-deadline-', timed)
  const sessions: Session[] = []
  try {
    const noon = live(await boot(['--config', folder, '--lane', 'noon'], env, { locks: locks(), now: time.now }))
    sessions.push(noon)
    time.set(new Date(2026, 10, 30, 23, 0).getTime())
    const fired = time.now()
    let asks = 0
    // Advance one hour per ask until the lane deadline or the untimed fallback.
    await expect(boot(['--config', folder, '--lane', 'night'], env, {
      locks: locks(), now: time.now, sleep: async () => { asks += 1; time.advance(3_600_000) },
    })).rejects.toThrow(/2026-11-30-noon \(lane noon, pid \d+\) still holds the instance, though the night lane fired .* It did not let go by .*, so 2026-11-30-night is not starting\./)
    expect(asks).toBe(hours)
    expect(await stops()).toHaveLength(1)
    expect(await refusals()).toEqual([expect.objectContaining({
      refused: '2026-11-30-night', lane: 'night', why: 'instance-busy-after-stop', liveRun: '2026-11-30-noon', liveLane: 'noon',
      at: new Date(fired + hours * 3_600_000).toISOString(),
    })])
    // The refused boot took nothing and released nothing: noon still holds its own claims.
    expect(await holds(noon)).toEqual([true, true])
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)

it('stops no run started by name, and a boot by name stops nothing', async () => {
  const { scratch, folder, env, locks, refusals, stops, time } = await twoLanes('positronic-make-way-named-')
  const sessions: Session[] = []
  const neverSleep = () => Promise.reject(new Error('a refused boot must not wait'))
  try {
    const byHand = live(await boot(['--config', folder, '--lane', 'noon', '--run', 'noon-by-hand'], env, { locks: locks(), now: time.now }))
    sessions.push(byHand)
    time.set(new Date(2026, 10, 30, 23, 0).getTime())
    await expect(boot(['--config', folder, '--lane', 'night'], env, { locks: locks(), now: time.now, sleep: neverSleep }))
      .rejects.toThrow(/Instance nova already runs noon-by-hand \(lane noon, pid \d+\); one run at a time/)
    expect(await stops()).toEqual([])
    expect(await holds(byHand)).toEqual([true, true])
    await byHand.close()
    sessions.splice(0)

    time.set(new Date(2026, 10, 30, 12, 30).getTime())
    const noon = live(await boot(['--config', folder, '--lane', 'noon'], env, { locks: locks(), now: time.now }))
    sessions.push(noon)
    time.set(new Date(2026, 10, 30, 23, 0).getTime())
    await expect(boot(['--config', folder, '--lane', 'night', '--run', 'night-by-hand'], env, { locks: locks(), now: time.now, sleep: neverSleep }))
      .rejects.toThrow(/Instance nova already runs 2026-11-30-noon \(lane noon, pid \d+\); one run at a time/)
    expect(await stops()).toEqual([])
    expect(await holds(noon)).toEqual([true, true])
    expect(await refusals()).toEqual([
      expect.objectContaining({ refused: '2026-11-30-night', liveRun: 'noon-by-hand', why: 'instance-busy' }),
      expect.objectContaining({ refused: 'night-by-hand', liveRun: '2026-11-30-noon', why: 'instance-busy' }),
    ])
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)

/**
 * The same takeover through the command a lane's scheduled job runs,
 * `positronic schedule run`, in two child processes on the wall clock with
 * scratch HOME and XDG state and a stub herdr on PATH. A stopped run reports
 * and then holds for its recap answer (`recapWait`, ten minutes); this case
 * ends that hold with SIGTERM once noon is reporting, the way its own process
 * would on any signal, so night's wait ends in seconds.
 */
it('hands the instance from noon to night through positronic schedule run, each process releasing only its own claims', async () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-make-way-cli-'))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state'), bin = join(scratch, 'bin')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(bin)])
  await writeFile(join(bin, 'herdr'), '#!/bin/sh\necho \'{"result":{}}\'\n')
  await chmod(join(bin, 'herdr'), 0o755)
  const hhmm = (at: number) => { const date = new Date(at); return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` }
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  // Noon's window closed when night's opened a minute ago; noon still runs, started early by hand, and refills.
  config.lanes.push({ name: 'noon', at: hhmm(Date.now() - 5 * 60_000), until: hhmm(Date.now() - 60_000), on: true, refill: true })
  config.lanes.push({ name: 'night', at: hhmm(Date.now() - 60_000), until: hhmm(Date.now() + 3 * 3_600_000), on: true })
  await writeConfig(config)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(scratch, 'config'), XDG_DATA_HOME: join(scratch, 'data'), PATH: `${bin}:${process.env.PATH ?? ''}` }
  const start = (...args: string[]) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), 'schedule', 'run', '--folder', folder, ...args], {
      cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let text = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { text += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { text += chunk })
    const exit = new Promise<number | null>((done) => child.once('exit', (code) => done(code)))
    return { child, output: () => text, exit }
  }
  const within = <T>(promise: Promise<T>, ms: number) =>
    Promise.race([promise, new Promise<'hung'>((done) => setTimeout(() => done('hung'), ms))])
  const instanceState = join(state, 'positronic', 'nova')
  const events = async (run: string) => (await readFile(join(instanceState, 'runs', run, 'log.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; origin?: unknown; phase?: string; prompt?: string; recap?: string })
  const noon = start('--lane', 'noon', '--early')
  let night: ReturnType<typeof start> | undefined
  try {
    await eventually(async () => /Lane noon running as \S+-noon\./.test(noon.output()) || noon.child.exitCode !== null, 30_000)
    expect(noon.output()).toMatch(/^Lane noon running as \S+-noon\./)
    const noonRun = /running as (\S+-noon)\./.exec(noon.output())![1]!

    night = start('--lane', 'night')
    await eventually(async () => (await events(noonRun)).some((event) => event.kind === 'phase.entered' && event.phase === 'reporting'), 30_000)
    expect((await events(noonRun)).find((event) => event.kind === 'run.stopped')).toMatchObject({ origin: { kind: 'schedule' } })
    // Night waits holding nothing: it has no run log, and has written no refusal.
    expect(night.child.exitCode).toBeNull()
    expect(night.output()).toBe('')
    expect((await readdir(join(instanceState, 'runs'))).filter((run) => run.endsWith('-night'))).toEqual([])

    const answerNoonRecap = async (): Promise<void> => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const log = await events(noonRun)
        if (log.some((event) => event.kind === 'prompt.sent' && event.prompt === 'build-recap')) {
          const recap = log.find((event) => event.kind === 'recap.published')?.recap
          if (recap !== undefined) {
            await writeFile(join(instanceState, 'control', `${noonRun}-receipt.json`), JSON.stringify({
              kind: 'receipt', runId: noonRun, recap, receipt: { kind: 'local-only' },
            }))
            return
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('stopped noon run never published its recap')
    }
    const answer = answerNoonRecap()
    expect(await within(noon.exit, 30_000), noon.output()).toBe(4)
    await answer
    expect(noon.output()).toBe(`Lane noon running as ${noonRun}.\nLane noon run ${noonRun} ended (unfinished).\n`)
    expect(await within(night.exit, 60_000), night.output()).toBe(5)
    const nightRun = /running as (\S+-night)\./.exec(night.output())?.[1]
    expect(night.output()).toBe(`Lane night running as ${nightRun}.\nLane night run ${nightRun} ended (idle).\n`)
    expect((await events(nightRun!)).some((event) => event.kind === 'run.claimed')).toBe(true)
    expect(await readFile(join(instanceState, 'refused.jsonl'), 'utf8').catch(() => '')).toBe('')
  } finally {
    for (const process of [noon, night]) if (process !== undefined && process.child.exitCode === null) process.child.kill('SIGKILL')
    await rm(scratch, { recursive: true, force: true })
  }
}, 150_000)
