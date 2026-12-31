import { appendFile, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { formatStatus, status, summaryOf } from '../src/status.js'
import { questions, writeConfig } from '../src/install-config.js'
import { ReadModelV1, ReadModelV2 } from '@positronic/deciding'
import { defaultLocksRoot, machineLocks, type HeldLock } from '@positronic/locks'
import { runClaimResource } from '../../daemon/src/claim.js'

const box = { folder: '' }
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const exec = promisify(execFile)
const stateHome = () => join(box.folder, 'xdg-state')
const instanceState = () => join(stateHome(), 'positronic/status-test')
const statusInBox = (args: readonly string[], follow?: Parameters<typeof status>[1]) =>
  status(args, follow, { XDG_STATE_HOME: stateHome() }, box.folder)
const claims = new Map<string, HeldLock>()
/** Hold the run's claim as its daemon does: an open log no daemon holds is a crashed run, not an open one. */
async function hold(run: string): Promise<void> {
  if (claims.has(run)) return
  const root = defaultLocksRoot({ XDG_STATE_HOME: stateHome() }, box.folder)
  const claim = await machineLocks({ instance: 'status-test', root })
    .acquire({ kind: 'resource', resource: runClaimResource('status-test', run) })
  if (claim.kind !== 'held') throw new Error(`claim on ${run} not taken`)
  claims.set(run, claim.lock)
}
async function withHerdrPane<T>(pane: string, run: () => Promise<T>): Promise<T> {
  const tools = join(box.folder, 'bin')
  await mkdir(tools)
  const herdr = join(tools, 'herdr')
  await writeFile(herdr, `#!/bin/sh\nprintf '%s\\n' '{"result":{"agent":{"pane_id":"${pane}"}}}'\n`)
  await chmod(herdr, 0o755)
  const previousPath = process.env['PATH']
  process.env['PATH'] = `${tools}:${previousPath ?? ''}`
  try {
    return await run()
  } finally {
    if (previousPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = previousPath
  }
}
beforeEach(async () => {
  box.folder = await mkdtemp(join(tmpdir(), 'positronic-status-'))
  const answers = ['status-test', box.folder, 'codex', '', '']
  await writeConfig(await questions(async () => answers.shift()!, box.folder))
})
afterEach(async () => {
  for (const lock of claims.values()) await lock.release()
  claims.clear()
  await rm(box.folder, { recursive: true, force: true })
})

async function fixtureLog(): Promise<void> {
  const directory = join(instanceState(), 'runs', '2026-10-15-night')
  await mkdir(directory, { recursive: true })
  const claimed = JSON.stringify({
    id: 'event-1', at: 1_791_091_200_000, kind: 'run.claimed',
    runId: '2026-10-15-night', lane: 'night', title: 'Night run',
  })
  const sent = JSON.stringify({
    id: 'event-2', at: 1_791_091_200_001, kind: 'prompt.sent', prompt: 'queue-empty',
    to: 'assistant-core', slots: { available: '4' }, fragments: ['queue-summary'],
  })
  await writeFile(join(directory, 'log.jsonl'), `${claimed}\n${sent}\n`)
  await hold('2026-10-15-night')
}

const AT = 1_791_091_200_000

async function logOf(...events: readonly Readonly<Record<string, unknown>>[]): Promise<void> {
  const directory = join(instanceState(), 'runs', '2026-10-15-night')
  await mkdir(directory, { recursive: true })
  const lines = events.map((event, index) => JSON.stringify({ id: `event-${index + 1}`, at: AT + index, ...event }))
  await writeFile(join(directory, 'log.jsonl'), `${lines.join('\n')}\n`)
  await hold('2026-10-15-night')
}

const claim = { kind: 'run.claimed', runId: '2026-10-15-night', lane: 'night', title: 'Night run' }
const logPath = () => join(instanceState(), 'runs', '2026-10-15-night', 'log.jsonl')
const appendEvent = (n: number, event: Readonly<Record<string, unknown>>) =>
  appendFile(logPath(), `${JSON.stringify({ id: `event-${n}`, at: AT + n, ...event })}\n`)
const firstPrompt = { kind: 'prompt.sent', prompt: 'queue-empty', to: 'assistant-core', slots: { available: '4' } }
const secondPrompt = { kind: 'prompt.sent', prompt: 'feed-queue', to: 'assistant-core', slots: { rows: '2' }, fragments: ['queue-summary'] }

type StreamLine =
  | { readonly version: 1; readonly kind: 'snapshot'; readonly model: Record<string, unknown> }
  | { readonly version: 1; readonly kind: 'patch'; readonly changes: readonly { readonly op: 'replace'; readonly path: string; readonly value: unknown }[] }

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let tries = 0; tries < 3_000; tries += 1) {
    const value = read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('nothing arrived on the stream')
}

/** What a consumer does with the stream: start from the snapshot, apply each patch. */
function applied(lines: readonly StreamLine[]): Record<string, unknown> {
  let model: Record<string, unknown> = {}
  for (const line of lines) {
    if (line.kind === 'snapshot') model = line.model
    else for (const change of line.changes) model = { ...model, [change.path.slice(1)]: change.value }
  }
  return model
}
const working = {
  kind: 'window.read',
  readings: [{ kind: 'reading', percent: 40, resetFace: '4:30am', readAt: AT + 2, source: '%1', paneState: 'working' }],
}

describe('positronic status', () => {
  it('prints the versioned read model from the instance event log as schema-valid JSON', async () => {
    await fixtureLog()

    const result = await statusInBox(['--json', '--folder', box.folder])
    const output: unknown = JSON.parse(result.stdout)

    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(ReadModelV2.safeParse(output).success).toBe(true)
    expect(output).toMatchObject({ version: 2, effectivePoolCaps: [], run: { id: '2026-10-15-night', lane: 'night', title: 'Night run' } })
    expect(output).toMatchObject({ prompts: { lastSent: { prompt: 'queue-empty', slots: { available: '4' }, fragments: ['queue-summary'] } } })
    const lines = (await readFile(join(instanceState(), 'runs/2026-10-15-night/log.jsonl'), 'utf8')).trim().split('\n')
    expect(lines.map((line) => JSON.parse(line))).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'run.claimed' }),
      expect.objectContaining({ kind: 'prompt.sent', slots: { available: '4' } }),
    ]))
  })

  it('reports the seed-derived fields as unrecorded rather than the CLI defaults', async () => {
    await logOf(claim, { kind: 'run.started' }, working)

    const output: unknown = JSON.parse((await statusInBox(['--json', '--folder', box.folder])).stdout)

    expect(output).toMatchObject({
      run: { zone: null, deadline: null },
      pools: { configuration: null },
      window: { high: null, reset: null },
      unrecorded: ['/run/zone', '/run/deadline', '/pools/configuration', '/window/high', '/window/reset'],
    })
  })

  it('takes the deadline the log recorded when the run started', async () => {
    await logOf(claim, { kind: 'run.started', deadline: AT + 3_600_000 })

    const output = JSON.parse((await statusInBox(['--json', '--folder', box.folder])).stdout) as { unrecorded: string[] }

    expect(output).toMatchObject({ run: { deadline: AT + 3_600_000 } })
    expect(output.unrecorded).not.toContain('/run/deadline')
  })

  it('prints the empty seeded read model when the instance has no run log', async () => {
    const result = await statusInBox(['--json', '--folder', box.folder])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ version: 2, effectivePoolCaps: [], run: { id: null, lane: null, phase: 'idle' }, rows: [] })
  })

  it('uses the HOME state directory when XDG_STATE_HOME is unset or relative', async () => {
    const run = join(box.folder, '.local/state/positronic/status-test/runs/2026-10-15-night')
    await mkdir(run, { recursive: true })
    await writeFile(join(run, 'log.jsonl'), `${JSON.stringify({ id: 'event-1', at: AT, ...claim })}\n`)

    const unset = await status(['--json', '--folder', box.folder], undefined, {}, box.folder)
    const relative = await status(['--json', '--folder', box.folder], undefined, { XDG_STATE_HOME: 'relative' }, box.folder)

    expect(JSON.parse(unset.stdout)).toMatchObject({ run: { id: '2026-10-15-night' } })
    expect(JSON.parse(relative.stdout)).toMatchObject({ run: { id: '2026-10-15-night' } })
  })

  it('builds the human summary only from the supplied read model', async () => {
    await fixtureLog()
    const result = await statusInBox(['--json', '--folder', box.folder])
    const model = JSON.parse(result.stdout) as Parameters<typeof summaryOf>[0]

    expect(summaryOf(model)).toBe('Night run — idle on night; 0 rows; 0 open decisions; origins: run, handoff, chat, ask.')
  })

  it('shows the chat share of the five-hour and weekly windows in terminal status', async () => {
    await logOf(claim, {
      kind: 'window.read',
      readings: [{
        kind: 'reading', percent: 63, resetFace: '4:30am', resetAt: AT + 1_000,
        weekPercent: 40, weekResetAt: AT + 7_000, instrument: 'payload', readAt: AT + 2,
        source: 'w1:p1', paneState: 'working',
      }],
    })

    const result = await withHerdrPane('w1:p1', () => statusInBox(['--folder', box.folder]))

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('chat 5h 63%, 7d 40%')
  })

  it('renders JSON and terminal output using only the complete read model', async () => {
    await fixtureLog()
    const json = await statusInBox(['--json', '--folder', box.folder])
    const model = JSON.parse(json.stdout) as Parameters<typeof summaryOf>[0]

    expect(formatStatus(model, false)).toBe(`${summaryOf(model)}\n`)
    expect(Object.keys(model)).toEqual([
      'version', 'unrecorded', 'run', 'pools', 'window', 'rows', 'blockers', 'prompts', 'produced', 'effectivePoolCaps',
    ])
  })

  it('registers the human summary on the positronic command', async () => {
    await fixtureLog()
    const { stdout } = await exec(tsx, [bin, 'status', '--folder', box.folder], { env: { ...process.env, HOME: box.folder, XDG_STATE_HOME: stateHome() } })

    expect(stdout.trim()).toBe('Night run — idle on night; 0 rows; 0 open decisions from this run; origins: run, handoff, chat, ask.')
  })
})

it('adds the Codex account and each host to the text view only', async () => {
  const path = join(box.folder, 'positronic.config.json')
  const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  await writeFile(path, JSON.stringify({ ...config, hosts: [{ name: 'here', os: 'linux', reserveMiB: 2000, agentNeedMiB: 500, maxAgents: 2, reach: { kind: 'local' } }] }))
  await logOf(claim, { kind: 'codex.account_read', account: {
    readAt: AT, planType: 'prolite', windows: [{ minutes: 10_080, percent: 40, resetsAt: null }], resetCredits: null,
  } })

  const text = (await statusInBox(['--folder', box.folder])).stdout
  expect(text).toContain('Codex (prolite): weekly window 40% spent')
  expect(text).toContain('host here (local, linux):')
  expect((await statusInBox(['--json', '--version', '3', '--folder', box.folder])).stdout).not.toMatch(/prolite|host here/)
})

it('positronic status shows a settling run with run.ended as idle', async () => {
  await logOf(claim, { kind: 'phase.entered', phase: 'settling' }, { kind: 'run.ended', outcome: 'crashed', origin: { kind: 'human', via: 'cli' }, causedBy: null })

  const result = await statusInBox(['--json', '--folder', box.folder])

  expect(JSON.parse(result.stdout)).toMatchObject({ run: { phase: 'idle' } })
})

describe('positronic pool-cap', () => {
  it('includes effective per-lane caps in status JSON and displays the limiting setting through the CLI', async () => {
    const config = JSON.parse(await readFile(join(box.folder, 'positronic.config.json'), 'utf8')) as {
      pools: Record<string, { concurrency: number }>
      lanes: Array<{ name: string; at: string; on: boolean; poolCaps?: Record<string, number> }>
    }
    config.pools = { codex: { concurrency: 4 } }
    config.lanes.push({ name: 'night', at: '23:00', on: true, poolCaps: { codex: 2 } })
    await writeFile(join(box.folder, 'positronic.config.json'), JSON.stringify(config, null, 2))

    const statusResult = await statusInBox(['--json', '--folder', box.folder])
    const output: unknown = JSON.parse(statusResult.stdout)
    const cli = await exec(tsx, [bin, 'pool-cap', '--folder', box.folder], { env: { ...process.env, HOME: box.folder, XDG_STATE_HOME: stateHome() } })

    expect(ReadModelV1.safeParse(output).success).toBe(false)
    expect(ReadModelV2.safeParse(output).success).toBe(true)
    expect(output).toMatchObject({ version: 2 })
    expect((output as { effectivePoolCaps: readonly { lane: string; pool: string; cap: number | null; limitedBy: string; familyCaps: Record<string, number> | null }[] }).effectivePoolCaps)
      .toContainEqual({ lane: 'night', pool: 'codex', cap: 1, limitedBy: 'lanes[night].concurrency (default 1)', familyCaps: null })
    expect(cli.stdout).toBe([
      'night: codex 1 (lanes[night].concurrency (default 1))',
      'night: claude 1 (lanes[night].concurrency (default 1))',
      'night: agy 1 (scheduler.defaults.pools.agy, lanes[night].concurrency (default 1))',
      '',
    ].join('\n'))
  })
})

describe('positronic status --follow', () => {
  it('streams a versioned snapshot and then a patch for each appended event', async () => {
    await logOf(claim)
    const lines: StreamLine[] = []
    const stop = new AbortController()
    const following = statusInBox(['--json', '--follow', '--folder', box.folder], {
      signal: stop.signal,
      intervalMs: 10,
      write: (text) => { for (const line of text.trim().split('\n')) lines.push(JSON.parse(line) as StreamLine) },
    })

    await until(() => lines[0])
    await appendEvent(2, firstPrompt)
    await until(() => lines[1])
    await appendEvent(3, secondPrompt)
    await until(() => lines[2])
    stop.abort()

    expect((await following).code).toBe(0)
    expect(lines.map((line) => [line.version, line.kind])).toEqual([[1, 'snapshot'], [1, 'patch'], [1, 'patch']])
    expect(lines[1]).toMatchObject({ changes: expect.arrayContaining([expect.objectContaining({ path: '/prompts', value: expect.objectContaining({ lastSent: expect.objectContaining({ prompt: 'queue-empty' }) }) })]) })
    expect(applied(lines)).toEqual(runModelFromStatus(await statusInBox(['--json', '--folder', box.folder])))
  })

  it('serves the stream from the positronic command until it is stopped', async () => {
    await logOf(claim)
    const child = spawn(tsx, [bin, 'status', '--json', '--follow', '--folder', box.folder], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: box.folder, XDG_STATE_HOME: stateHome() },
    })
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    const received = () => out.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as StreamLine)

    try {
      await until(() => received()[0])
      await appendEvent(2, firstPrompt)
      await until(() => received()[1])
    } finally {
      child.kill('SIGTERM')
    }

    expect(await exited).toBe(0)
    expect(received()[0]).toMatchObject({ version: 1, kind: 'snapshot', model: { run: { id: '2026-10-15-night' } } })
    expect(applied(received())).toEqual(runModelFromStatus(await statusInBox(['--json', '--folder', box.folder])))
  }, 15_000)
})

function runModelFromStatus(result: Awaited<ReturnType<typeof statusInBox>>): Record<string, unknown> {
  const model = JSON.parse(result.stdout) as Record<string, unknown>
  delete model['effectivePoolCaps']
  model['version'] = 1
  return model
}

it('selects either legacy snapshot explicitly and rejects unsupported streams', async () => {
  await fixtureLog()
  for (const version of [1, 2]) {
    const result = await statusInBox(['--json', '--version', String(version), '--folder', box.folder])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ version })
    expect((version === 1 ? ReadModelV1 : ReadModelV2).safeParse(JSON.parse(result.stdout)).success).toBe(true)
  }
  expect((await statusInBox(['--json', '--version', '2', '--follow', '--folder', box.folder], {
    signal: AbortSignal.abort(), write: () => { throw new Error('unsupported stream wrote output') },
  })).code).toBe(2)
})

async function handoffFixtures() {
  const handoffs = join(instanceState(), 'work', 'handoffs')
  await mkdir(handoffs, { recursive: true })
  for (const state of ['working', 'done', 'stopped', 'queued']) {
    await writeFile(join(handoffs, state + '.json'), JSON.stringify({
      id: state, state, origin: 'handoff', repo: box.folder, brief: 'test', harness: 'codex', integrationLane: 'night',
      model: { requested: null, resolved: null, resolution: 'unresolved' }, returnAddress: { role: 'chat', instance: 'status-test' },
      createdAt: new Date(AT).toISOString(), cost: { dollars: null, tokens: null }, sentinel: null,
      handoff: { sessionId: null, stops: [], completedStops: [], atStop: null, lastReply: null, failure: null, reports: [] },
    }))
  }
}

it('projects open logs, closed and open handoffs and pool settings through the command', async () => {
  const answers = ['status-test', box.folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, box.folder)
  await writeConfig({ ...config, pools: { codex: { concurrency: 2, budget: { shape: 'window', ceilingPct: 85 } } } })
  await logOf(claim, { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 0, paceGap: 4 } })
  for (const id of ['second', 'closed']) {
    const folder = join(instanceState(), 'runs', id)
    await mkdir(folder, { recursive: true })
    const events = [{ ...claim, runId: id, title: id, id: 'start', at: AT + 10 }]
    await writeFile(join(folder, 'log.jsonl'), JSON.stringify(events[0]) + '\n' +
      (id === 'closed' ? JSON.stringify({ kind: 'run.ended', at: AT + 11, id: 'end' }) + '\n' : ''))
    await hold(id)
  }
  await handoffFixtures()
  await withHerdrPane('stub', async () => {
    const env = { ...process.env, HOME: box.folder, XDG_STATE_HOME: stateHome() }
    const { stdout } = await exec(tsx, [bin, 'status', '--json', '--version', '3', '--folder', box.folder], { env })
    expect(JSON.parse(stdout)).toMatchObject({
      version: 3, runs: [{ id: 'second' }, { id: claim.runId }], displayRunId: 'second',
      handoffs: [{ id: 'done' }, { id: 'queued' }, { id: 'stopped' }, { id: 'working', sourceRunId: null }], handoffSummary: { activeCount: 2 },
      displayBudgetPoolId: 'codex', pools: [{ id: 'codex', ceilingPct: 85, percent: 0, paceGap: 4 }],
    })
    const terminal = await statusInBox(['--folder', box.folder])
    for (const name of ['second', 'Night run', 'done', 'working', 'codex']) expect(terminal.stdout).toContain(name)
    expect(terminal.stdout).not.toContain('closed')
  })
}, 15000)

it('follows v3 changes without a new latest log', async () => {
  const lines: unknown[] = []
  const stop = new AbortController()
  const following = statusInBox(['--json', '--version', '3', '--follow', '--folder', box.folder], {
    signal: stop.signal, intervalMs: 10, write: line => lines.push(JSON.parse(line)),
  })
  try {
    await until(() => lines[0])
    await handoffFixtures()
    await until(() => lines.some(line => (line as { handoffs: unknown[] }).handoffs.length === 4) || undefined)
    const path = join(instanceState(), 'work', 'handoffs', 'working.json')
    const saved = await readFile(path, 'utf8')
    await writeFile(path, '{')
    await until(() => (lines.at(-1) as { stale: boolean }).stale || undefined)
    expect(lines.at(-1)).toMatchObject({ version: 3, stale: true, handoffSummary: { activeCount: 2 } })
    await writeFile(path, saved)
    await until(() => !(lines.at(-1) as { stale: boolean }).stale || undefined)
    expect(lines[0]).toMatchObject({ version: 3, runs: [], handoffs: [] })
  } finally {
    stop.abort()
    await following
  }
})

it('maps the pane reset to its window pool only', async () => {
  const answers = ['status-test', box.folder, 'claude', '', '']
  await writeConfig({ ...await questions(async () => answers.shift()!, box.folder),
    pools: {
      claude: { concurrency: 1, budget: { shape: 'window', ceilingPct: 75 } },
      codex: { concurrency: 1, budget: { shape: 'window', ceilingPct: 90 } },
    },
  })
  await logOf(claim, { kind: 'window.read', readings: [{ ...working.readings[0], resetAt: AT + 60000 }] })
  const result = await withHerdrPane('stub', () => statusInBox(['--json', '--version', '3', '--folder', box.folder]))
  expect(JSON.parse(result.stdout)).toMatchObject({ pools: [
    { id: 'claude', percent: 40, ceilingPct: 75, resetAt: AT + 60000 },
    { id: 'codex', percent: null, ceilingPct: 90, resetAt: null },
  ] })
})

it.each(['w1:p1', 'missing'])('refreshes the chat pane during follow after starting with %s', async first => {
  const args = ['--json', '--version', '3', '--folder', box.folder]
  const reading = (source: string, percent: number) => ({
    kind: 'window.read', readings: [{ ...working.readings[0], source, percent }],
  })
  await logOf(claim, reading('w1:p1', 12))
  await withHerdrPane(first, async () => {
    const herdr = join(box.folder, 'bin', 'herdr')
    if (first === 'missing') await writeFile(herdr, '#!/bin/sh\nexit 1\n')
    const lines: unknown[] = []
    const stop = new AbortController()
    const following = statusInBox([...args, '--follow'], {
      signal: stop.signal, intervalMs: 10, write: line => lines.push(JSON.parse(line)),
    })
    try {
      await until(() => lines[0])
      expect(lines[0]).toMatchObject({ chat: first === 'missing' ? null : { percent: 12 } })
      await writeFile(herdr, '#!/bin/sh\nprintf "%s\\n" \'{"result":{"agent":{"pane_id":"w1:p2"}}}\'\n')
      await appendEvent(3, reading('w1:p2', 44))
      const snapshot = JSON.parse((await statusInBox(args)).stdout)
      expect(snapshot.chat).toMatchObject({ percent: 44 })
      await expect.poll(() => lines.at(-1)).toMatchObject({ chat: snapshot.chat })
    } finally {
      stop.abort()
      await following
    }
  })
})

it('renders a recorded pool hold and distinguishes a guessed retry in terminal follow', async () => {
  const answers = ['status-test', box.folder, 'codex', '', '']
  await writeConfig({ ...await questions(async () => answers.shift()!, box.folder),
    pools: { codex: { concurrency: 1, budget: { shape: 'window', ceilingPct: 80 } } },
  })
  const resets = Date.now() + 60_000
  const hold = {
    kind: 'task.limited', task: 'row', pane: 'w1:p1', pool: 'codex', detail: 'limit', resets, until: resets + 1_000,
  }
  await logOf(claim, { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 20 } }, hold)
  const args = ['--folder', box.folder]
  await withHerdrPane('stub', async () => {
    const { stdout } = await statusInBox(args)
    expect(stdout.split('\n').find(line => line.startsWith('pool codex — ')))
      .toContain(`held for a usage limit (reset ${new Date(resets).toISOString()})`)
    const lines: string[] = []
    const stop = new AbortController()
    const following = statusInBox([...args, '--follow'], {
      signal: stop.signal, intervalMs: 10, write: line => lines.push(line),
    })
    try {
      await expect.poll(() => lines[0]).toBe(stdout)
      await appendEvent(4, { kind: 'task.limit_lifted', task: 'row', pool: 'codex', at: Date.now() })
      await appendEvent(5, { ...hold, guessed: true })
      await expect.poll(() => lines.at(-1)?.split('\n').find(line => line.startsWith('pool codex — ')))
        .toContain('held for a usage limit (reset unknown)')
    } finally {
      stop.abort()
      await following
    }
  })
})
