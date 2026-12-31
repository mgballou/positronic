/**
 * **When a pool reader's figure was taken, how long it may take to answer, and when it is asked again.**
 * A booted daemon on a scratch HOME runs a stub reader command; nothing reaches a vendor or herdr.
 */
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { decide, instant, mins, paneId, ruleId, secs, spentShare, taskId, underfilledPools } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { boot } from '../src/main.js'
import type { BootDependencies, DaemonSession } from '../src/main.js'
import { account } from './fixtures/limit-daemon.js'
import { trustCodexCwds } from './support/codex-trust.js'

/** Counts its runs, waits `delayMs`, then prints `print`; both come from files the test rewrites. */
const STUB = `
import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync('reader-runs', String(process.pid) + '\\n')
const { delayMs, print } = JSON.parse(readFileSync('reader.json', 'utf8'))
setTimeout(() => process.stdout.write(JSON.stringify(print)), delayMs)
`

type Daemon = {
  readonly session: DaemonSession
  readonly cli: (command: string) => string
  readonly started: string[]
  /** One daemon pass, as `runSession` makes it. */
  readonly pass: () => Promise<void>
  readonly answer: (print: Record<string, unknown>, delayMs?: number) => Promise<void>
  readonly runs: (reader?: 'reader' | 'spare' | 'credit') => Promise<number[]>
  readonly refusals: () => Promise<string[]>
  /** The refusal lines as logged, without their ids and times. */
  readonly refusalLines: () => Promise<Record<string, unknown>[]>
  readonly advance: (ms: number) => void
  readonly now: () => number
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Trial = {
  readonly empty?: boolean
  readonly extraPools?: boolean
  readonly endsWith?: 'claude'
  readonly delayMs?: number
  /** The reader command's source, in place of the stub. */
  readonly script?: string
  /** The harness the row runs on and the pool it draws from. */
  readonly kind?: 'claude' | 'codex'
  readonly observePane?: NonNullable<BootDependencies['observePane']>
  readonly askCodexAccount?: () => Promise<unknown>
}

async function addTrialPools(config: Awaited<ReturnType<typeof questions>>, folder: string, trial: Trial): Promise<void> {
  if (trial.extraPools) {
    config.pools = {
      ...config.pools,
      spare: { concurrency: 1, budget: { shape: 'window', ceilingPct: 80, reader: { command: [process.execPath, 'spare.mjs'] } } },
      credit: { concurrency: 0, budget: { shape: 'metered', reader: { command: [process.execPath, 'credit.mjs'] } } },
    }
    for (const [name, answer] of Object.entries({ spare: { fiveHourPct: 18 }, credit: { leftUsd: 12.34 } })) {
      await writeFile(join(folder, name + '.mjs'), `import { appendFileSync } from 'node:fs'
appendFileSync('${name}-runs', String(process.pid) + '\\n')
console.log(${JSON.stringify(JSON.stringify(answer))})
`)
    }
  }
  if (trial.endsWith !== undefined) config.lanes[0]!.endsWith = trial.endsWith
}

function invokeCli(folder: string, bin: string, env: NodeJS.ProcessEnv): (command: string) => string {
  return (command) => {
    const built = process.env['TEST_BUILT_CLI']
    const entry = built === undefined ? ['--import', 'tsx', 'apps/cli/src/bin.ts'] : [built]
    return execFileSync(process.execPath, [...entry, command, '--folder', folder], {
      env: { ...process.env, ...env, PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` },
      encoding: 'utf8', timeout: 15_000,
    })
  }
}

async function daemon(print: Record<string, unknown>, trial: Trial = {}): Promise<Daemon> {
  const kind = trial.kind ?? 'claude'
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-pool-reader-'))
  cleanups.push(() => rm(scratch, { recursive: true, force: true }))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state'), work = join(scratch, 'work')
  await Promise.all([mkdir(home), mkdir(join(folder, 'queue', 'night'), { recursive: true }), mkdir(work)])
  const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = withoutStopTimes(await questions(async () => answers.shift()!, home))
  config.pools = {
    ...config.pools,
    [kind]: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95, reader: { command: [process.execPath, 'reader.mjs'] } } },
  }
  await addTrialPools(config, folder, trial)
  await writeConfig(config)
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify(trial.empty ? [] : [
    { name: 'row-0', brief: 'Do the row.', cwd: work, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
      ...(kind === 'codex' ? { agent: { kind, pool: kind } } : {}) },
  ]))
  await trustCodexCwds(join(home, '.codex'), work)
  await writeFile(join(folder, 'reader.mjs'), trial.script ?? STUB)
  const answer = (next: Record<string, unknown>, delay = 0): Promise<void> =>
    writeFile(join(folder, 'reader.json'), JSON.stringify({ delayMs: delay, print: next }))
  await answer(print, trial.delayMs ?? 0)

  const bin = join(scratch, 'bin')
  await mkdir(bin)
  for (const tool of ['herdr', 'gh', 'systemctl']) await writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: join(home, 'runtime') }
  const started: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      started.push(request.name ?? '')
      return { runner: `fake:${request.name ?? ''}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  let ahead = 0
  const now = (): number => Date.now() + ahead
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'pool-reader'], env, {
    locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
    now,
    taskAdapters: { [kind]: adapter },
    sendPrompt: async () => undefined,
    hasTaskPane: async () => true,
    observePane: trial.observePane ?? (async () => ({ kind: 'open', screen: 'working on the task' })),
    ...(trial.askCodexAccount === undefined ? {} : { askCodexAccount: trial.askCodexAccount }),
    herdrRun: () => { throw new Error('no herdr in this test') },
    probeHarness: async () => undefined,
    pullRequests: async () => [],
    measureDisk: async () => 1n << 50n,
  })
  if ('reason' in session) throw new Error(`the run was already ${session.reason}`)
  cleanups.push(() => session.close())

  return {
    session, started, answer, now,
    cli: invokeCli(folder, bin, env),
    advance: (ms) => { ahead += ms },
    pass: async () => {
      await session.readInputs()
      await session.observeTasks()
      await session.dispatch(await session.nextDecision())
    },
    runs: async (reader = 'reader') => {
      const text = await readFile(join(folder, reader + '-runs'), 'utf8').catch(() => '')
      return text.split('\n').filter((line) => line !== '').map(Number)
    },
    refusals: async () => (await session.log.events()).flatMap((event) => event.kind === 'queue.rowRefused' ? [event.why] : []),
    refusalLines: async () => (await session.log.events()).flatMap((event) => {
      if (event.kind !== 'queue.rowRefused') return []
      const { row, why, pool, heldBy, window, detail } = event
      return [JSON.parse(JSON.stringify({ row, why, pool, heldBy, window, detail })) as Record<string, unknown>]
    }),
  }
}

const room = { fiveHourPct: 10, weekPct: 10, resetsAt: null }

const until = async (done: () => Promise<boolean> | boolean, ms: number): Promise<void> => {
  const end = Date.now() + ms
  while (!(await done())) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}

it('holds a row on a figure whose own readAt is old, though the reader does not call it stale', async () => {
  const d = await daemon({ ...room, readAt: new Date(Date.now() - Number(mins(60))).toISOString() })
  await d.pass()
  expect(d.started).toEqual([])
  expect(await d.refusals()).toEqual(['pool-reading-stale'])
}, 60_000)

it.each([
  ['a recent readAt', { readAt: new Date().toISOString() }],
  ['no readAt', {}],
  ['a readAt that is not a time', { readAt: 'this morning' }],
  ['a readAt in epoch seconds', { readAt: Date.now() / 1000 }],
  ['a readAt in the future', { readAt: Date.now() + Number(mins(60)) }],
])('starts the row on a figure with %s', async (_, extra) => {
  const d = await daemon({ ...room, ...extra })
  await d.pass()
  expect(d.started).toEqual(['row-0'])
}, 60_000)

it('uses a reader that answers after 20 seconds, and no pass waits for it', async () => {
  const d = await daemon(room, { delayMs: Number(secs(20)) })
  const passes: number[] = []
  await until(async () => {
    const before = Date.now()
    await d.pass()
    passes.push(Date.now() - before)
    return d.started.length > 0
  }, Number(secs(60)))
  expect(Math.max(...passes)).toBeLessThan(Number(secs(10)))
  expect(await d.runs()).toHaveLength(1)
}, 90_000)

it('reads the pool again once its usage-limit hold passes, inside the five minutes a figure is kept', async () => {
  const d = await daemon({ fiveHourPct: 100, weekPct: 10, resetsAt: null })
  await d.pass()
  expect(await d.runs()).toHaveLength(1)
  const at = instant(d.now())
  await d.session.log.append({
    at, kind: 'task.limited', task: taskId('earlier-row'), pane: paneId('earlier:1'), pool: 'claude',
    resets: instant(at + Number(mins(1))), until: instant(at + Number(mins(1))), detail: 'You have hit your limit',
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  })
  await d.pass()
  expect(d.started).toEqual([])
  expect(await d.runs()).toHaveLength(1)

  await d.answer(room)
  d.advance(Number(mins(2)))
  await d.pass()
  expect(await d.runs()).toHaveLength(2)
  expect(d.started).toEqual(['row-0'])
}, 60_000)

it('stops the reader command when the session closes', async () => {
  const d = await daemon(room, { delayMs: Number(secs(60)) })
  await d.pass()
  await until(async () => (await d.runs()).length === 1, Number(secs(20)))
  const [pid] = await d.runs()
  expect(alive(pid!)).toBe(true)
  await d.session.close()
  await until(() => !alive(pid!), Number(secs(10)))
}, 60_000)

it('asks Codex itself when its reader’s figure is too old to admit a row', async () => {
  const d = await daemon(
    { ...room, readAt: Date.now() - Number(mins(60)) },
    { kind: 'codex', askCodexAccount: async () => account({ used: 10, resetsAt: new Date(Date.now() + Number(mins(90))).toISOString() }) },
  )
  await d.pass()
  expect(d.started).toEqual(['row-0'])
}, 60_000)

it.each([
  ['requeues', 'a current figure says the pool is spent', 0, {}, 'task.limit_requeued'],
  ['abandons', 'the figure saying so is old', Number(mins(60)), {}, 'task.abandoned'],
  ['abandons', 'the spent figure has a null version', 0, { version: null }, 'task.abandoned'],
] as const)('%s a row whose pane closed when %s', async (_, __, age, extra, expected) => {
  let closed = false
  const d = await daemon(room, { observePane: async () => closed ? { kind: 'closed' } : { kind: 'open', screen: 'working on the task' } })
  await d.pass()
  expect(d.started).toEqual(['row-0'])

  await d.answer({ fiveHourPct: 100, weekPct: 10, resetsAt: null, readAt: d.now() + Number(mins(6)) - age, ...extra })
  d.advance(Number(mins(6)))
  closed = true
  await d.session.observeTasks()
  const kinds = (await d.session.log.events()).map((event) => event.kind)
  expect(kinds).toContain(expected)
}, 60_000)

it('holds a row at a daily limit read by the script in docs/pool-reader.md, and starts it after the reset', async () => {
  const page = await readFile(new URL('../../../docs/pool-reader.md', import.meta.url), 'utf8')
  const script = /```js\n([\s\S]*?)```/.exec(page)?.[1]
  expect(script?.trim().split('\n').length).toBeLessThanOrEqual(10)

  const bin = await mkdtemp(join(tmpdir(), 'positronic-acme-'))
  cleanups.push(() => rm(bin, { recursive: true, force: true }))
  await writeFile(join(bin, 'acme'), `#!/bin/sh\ncat '${join(bin, 'usage.json')}'\n`)
  await chmod(join(bin, 'acme'), 0o755)
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`)
  const spend = (used: number, resetsInHours: number): Promise<void> => writeFile(join(bin, 'usage.json'),
    JSON.stringify({ used, limit: 500, resetsAt: new Date(Date.now() + Number(mins(60)) * resetsInHours).toISOString() }))

  await spend(480, 2)
  const d = await daemon({}, { script: script! })
  await d.pass()
  await d.pass()
  expect(d.started).toEqual([])
  expect(await d.refusalLines()).toEqual([{ row: 'row-0', why: 'pool-budget-reached', pool: 'claude', window: 'daily' }])

  await spend(5, 26)
  d.advance(Number(mins(6)))
  await d.pass()
  expect(d.started).toEqual(['row-0'])
}, 60_000)

it('starts nothing on an answer it refuses, and logs the field at fault', async () => {
  const d = await daemon({ version: 2, windows: [{ name: 'daily', minutes: 1440, percent: 140, resetsAt: null }] })
  await d.pass()
  expect(d.started).toEqual([])
  expect(await d.refusalLines()).toEqual([
    { row: 'row-0', why: 'pool-reading-unavailable', pool: 'claude', detail: 'windows[0].percent must be a number from 0 to 100' },
  ])
}, 60_000)

it.each(['claude', 'codex'] as const)('refuses a null version for %s without a fallback reading', async (kind) => {
  const d = await daemon(
    { ...room, version: null, windows: [{ name: 'daily', minutes: 1440, percent: 100, resetsAt: null }] },
    { kind, askCodexAccount: async () => null },
  )
  await d.pass()
  expect(d.started).toEqual([])
  expect(await d.refusalLines()).toEqual([
    { row: 'row-0', why: 'pool-reading-unavailable', pool: kind, detail: 'version must be 1 or 2' },
  ])
}, 60_000)

it('uses a valid Codex fallback when the configured reader prints a null version', async () => {
  const d = await daemon(
    { ...room, version: null },
    { kind: 'codex', askCodexAccount: async () => account({ used: 100, resetsAt: new Date(Date.now() + Number(mins(90))).toISOString() }) },
  )
  await d.pass()
  expect(d.started).toEqual([])
  // The daemon logs a Codex figure before it decides, so the decision holds the row and admission is never asked.
  expect((await d.session.log.events()).filter((event) => event.kind === 'run.no_room'))
    .toMatchObject([{ task: 'row-0', why: 'pool-budget-reached', pool: 'codex', heldBy: 'five-hour' }])
}, 60_000)

it('logs the current window again when it returns as the limit', async () => {
  const print = (name: string) => ({ version: 2, windows: [{ name, minutes: 1440, percent: 99, resetsAt: null }] })
  const d = await daemon(print('daily'))
  await d.pass()
  for (const name of ['alternate', 'daily']) {
    await d.answer(print(name))
    d.advance(Number(mins(6)))
    await d.pass()
  }

  expect(await d.runs()).toHaveLength(3)
  expect(d.started).toEqual([])
  expect(await d.refusalLines()).toEqual(['daily', 'alternate', 'daily'].map((window) => ({
    row: 'row-0', why: 'pool-budget-reached', pool: 'claude', window,
  })))
}, 60_000)

const daily = (percent: number, resetsAt: number | null = null) =>
  ({ version: 2, windows: [{ name: 'daily', minutes: 1440, percent, resetsAt }] })

it('shows three daemon reader figures through status, budgets and week', async () => {
  const resetsAt = Date.now() + Number(mins(60))
  const d = await daemon(daily(27, resetsAt), { empty: true, extraPools: true })
  const { state } = await d.session.readInputs()
  expect(state.poolReadings?.['claude']).toMatchObject({ percent: 27, resetsAt })
  expect(state.poolReadings?.['spare']).toMatchObject({ percent: 18 })
  expect(state.poolReadings?.['credit']).toMatchObject({ leftUsd: 12.34 })
  const outputs = ['status', 'budgets', 'week'].map(d.cli)
  for (const phrase of ['27% of 95%', '18% of 80%', '$12.34 left']) {
    const lines = outputs.map(output => output.split('\n').find(line => line.includes(phrase)))
    expect(lines[0]).toContain('read ')
    expect(lines).toEqual([lines[0], lines[0], lines[0]])
  }
  expect(await d.runs()).toHaveLength(1)
  expect(await d.runs('spare')).toHaveLength(1)
  expect(await d.runs('credit')).toHaveLength(1)
  if (process.env['TEST_BUILT_CLI'] !== undefined) {
    const commands = ['status', 'budgets', 'week']
    for (const [index, output] of outputs.entries()) {
      console.info(commands[index] + '\n' + output.split('\n').filter(line => line.startsWith('pool ')).join('\n'))
    }
  }
}, 60_000)

it('records a reader on its existing cadence, and drops spent evidence after a refusal', async () => {
  const d = await daemon(daily(98), { empty: true })
  const first = (await d.session.readInputs()).state
  await d.session.readInputs()
  expect(first.poolReadings?.['claude']).toMatchObject({ percent: 98, window: 'daily' })
  expect(await d.runs()).toHaveLength(1)

  d.advance(Number(mins(5)))
  await d.session.readInputs()
  await d.answer({ ...daily(98), stale: true })
  d.advance(Number(mins(5)))
  const unknown = (await d.session.readInputs()).state
  expect(unknown.poolReadings?.['claude']).toMatchObject({ percent: null })
  const readings = (await d.session.log.events()).filter(event => event.kind === 'pool.budget_read')
  expect(readings).toHaveLength(3)
  expect(await d.runs()).toHaveLength(3)
}, 60_000)

it('offers only idle pools with room and stops refill when every pool is spent', async () => {
  const d = await daemon(daily(98), { empty: true })
  const { state } = await d.session.readInputs()
  const run = { ...state, phase: 'armed' as const, refill: true, startedAt: instant(d.now()), deadline: null }
  const now = instant(d.now())
  expect(underfilledPools(run, now)).toEqual([])
  const spent = decide(run, now)
  expect(spent.phase).toBe('reporting')
  expect(spent.commands).not.toContainEqual({ kind: 'wake', prompt: 'queue-empty' })
  d.advance(Number(mins(16)))
  expect(underfilledPools(run, instant(d.now()))).toMatchObject([{ pool: 'claude' }])
  expect(decide(run, instant(d.now())).commands).toContainEqual({ kind: 'wake', prompt: 'queue-empty' })
}, 60_000)

it('keeps custom spent figures out of the Claude window hold and row admission', async () => {
  const d = await daemon(daily(98))
  const { state } = await d.session.readInputs()
  await d.pass()
  expect(await d.refusalLines()).toMatchObject([{ why: 'pool-budget-reached', window: 'daily' }])
  const decision = decide({ ...state, phase: 'dispatching' }, instant(d.now()))
  expect(decision.commands).not.toContainEqual({ kind: 'wake', prompt: 'window-exhausted' })
  expect(decision.phase).not.toBe('holding')
  expect(state.poolReadings?.['claude']).toMatchObject({ percent: 98 })
}, 60_000)

it('ends a lane only on a current accepted crossing of its own reader limit', async () => {
  const d = await daemon(daily(98, Date.now() + Number(mins(1))), { empty: true, endsWith: 'claude', delayMs: 800 })
  const pending = d.session.readInputs()
  await until(async () => (await d.runs()).length === 1, Number(secs(10)))
  d.advance(Number(mins(2)))
  const { state: unknown } = await pending
  expect(unknown.endingBudgetReached).toBe(false)
  expect(decide({ ...unknown, phase: 'settling', deadline: null }, instant(d.now())).phase).not.toBe('reporting')

  await d.answer(daily(98))
  d.advance(Number(mins(5)))
  const { state: known } = await d.session.readInputs()
  expect(known.endingBudgetReached).toBe(true)
  expect(decide({ ...known, phase: 'settling', deadline: null }, instant(d.now())).phase).toBe('reporting')
}, 60_000)

it('shows the date of a weeks-old sample without its figure on all three commands', async () => {
  const d = await daemon(daily(27), { empty: true })
  const at = instant(Date.now() - Number(mins(21 * 24 * 60)))
  await d.session.log.append({ kind: 'pool.budget_read', pool: 'claude', at, reading: { shape: 'window', percent: spentShare(27) } })
  for (const command of ['status', 'budgets', 'week']) {
    expect(d.cli(command)).toContain(`pool claude — no reading since ${new Date(at).toISOString()}`)
  }
}, 60_000)
