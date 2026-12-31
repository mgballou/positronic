import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant, lastSignalOf, lockId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { trustCodexCwds } from './support/codex-trust.js'

const MINUTE = 60_000
const START = 1_800_000_000_000

type HerdrFixtureState = {
  panes: string[]
  screen: string
  status: 'working' | 'idle' | 'done'
  failRead: boolean
  unreadablePane?: string
}

const fakeHerdrSource = String.raw`import { appendFile, readFile, writeFile } from 'node:fs/promises'
const statePath = process.env['FAKE_HERDR_STATE']!
const logPath = process.env['FAKE_HERDR_LOG']!
const rawArgs = process.argv.slice(2)
const args = rawArgs[0] === '--session' ? rawArgs.slice(2) : rawArgs
const state = JSON.parse(await readFile(statePath, 'utf8')) as {
  panes: string[]; screen: string; status: string; failRead: boolean; unreadablePane?: string
}
await appendFile(logPath, JSON.stringify(args) + '\n')
const [area, action, target] = args
const out = (value: unknown) => process.stdout.write(JSON.stringify(value))
if (area === 'workspace' && action === 'create') {
  const label = args[args.indexOf('--label') + 1] ?? 'task'
  const pane = 'pane-' + label
  if (!state.panes.includes(pane)) state.panes.push(pane)
  await writeFile(statePath, JSON.stringify(state))
  out({ result: { workspace: { workspace_id: 'ws-' + label }, root_pane: { pane_id: pane } } })
} else if (area === 'workspace' && action === 'close') {
  const name = String(target ?? '').replace(/^ws-/, '')
  state.panes = state.panes.filter((pane) => pane !== 'pane-' + name)
  await writeFile(statePath, JSON.stringify(state))
  out({ result: {} })
} else if (area === 'pane' && action === 'list') {
  out({ result: { panes: state.panes.map((pane_id) => ({ pane_id, workspace_id: pane_id.replace(/^pane-/, 'ws-') })) } })
} else if (area === 'workspace' && action === 'list') {
  out({ result: { workspaces: state.panes.map((pane) => ({ workspace_id: pane.replace(/^pane-/, 'ws-'), label: pane.replace(/^pane-/, '') })) } })
} else if (area === 'agent' && action === 'list') {
  out({ result: { agents: [] } })
} else if (area === 'pane' && action === 'read') {
  if (state.failRead) { process.stderr.write('pane unreadable\n'); process.exit(1) }
  out({ result: { text: target === state.unreadablePane ? '' : state.screen } })
} else if (area === 'pane' && action === 'close') {
  state.panes = state.panes.filter((pane) => pane !== target)
  await writeFile(statePath, JSON.stringify(state))
  out({ result: {} })
} else if (area === 'agent' && action === 'get') {
  out({ result: { agent: { name: target, agent_status: state.status } } })
} else {
  out({ result: {} })
}
`

async function setupDaemon(runName: string, initial: HerdrFixtureState) {
  const scratch = await mkdtemp(join(tmpdir(), `positronic-nudge-live-${runName}-`))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const bin = join(scratch, 'bin')
  const control = join(state, 'positronic', 'nova', 'control')
  const herdrStatePath = join(scratch, 'herdr-state.json')
  const herdrLogPath = join(scratch, 'herdr-calls.jsonl')
  await Promise.all([
    mkdir(home), mkdir(folder), mkdir(bin), mkdir(control, { recursive: true }),
    writeFile(herdrStatePath, JSON.stringify(initial)),
    writeFile(herdrLogPath, ''),
  ])
  const scriptPath = join(scratch, 'fake-herdr.ts')
  await writeFile(scriptPath, fakeHerdrSource)
  const herdrBin = join(bin, 'herdr')
  await writeFile(herdrBin, `#!/bin/sh\nexec node --experimental-strip-types "${scriptPath}" "$@"\n`)
  await chmod(herdrBin, 0o755)

  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true, concurrency: 2 })
  config.pools = { secondary: { concurrency: 1, budget: { shape: 'seat' } } }
  await writeConfig(config)
  await trustCodexCwds(join(home, '.codex'), folder)

  let now = START
  const priorPath = process.env['PATH']
  const priorState = process.env['FAKE_HERDR_STATE']
  const priorLog = process.env['FAKE_HERDR_LOG']
  const priorXdg = process.env['XDG_STATE_HOME']
  process.env['PATH'] = `${bin}:${priorPath ?? ''}`
  process.env['FAKE_HERDR_STATE'] = herdrStatePath
  process.env['FAKE_HERDR_LOG'] = herdrLogPath
  // The row locks read the machine's lock folder from the process environment: keep it in the scratch state.
  process.env['XDG_STATE_HOME'] = state

  const env = { HOME: home, XDG_STATE_HOME: state }
  const open = () => boot(['--config', folder, '--lane', 'night', '--run', runName], env, {
    locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now,
  })
  const addRow = (id: string, lock: string | null = 'repo-lock', pool?: string) => writeFile(join(control, `add-${id}.json`), JSON.stringify({
    kind: 'add',
    task: {
      id, budget: 5, minutes: 360, lock, cwd: folder, brief: `Work on ${id}.`,
      ...(pool === undefined ? {} : { agent: { kind: 'codex', model: 'gpt-5.5', pool } }),
    },
    runId: runName,
    origin: { kind: 'human', via: 'cli' },
  }))
  const setHerdr = async (patch: Partial<HerdrFixtureState>) => {
    const current = JSON.parse(await readFile(herdrStatePath, 'utf8')) as HerdrFixtureState
    await writeFile(herdrStatePath, JSON.stringify({ ...current, ...patch }))
  }
  const readHerdr = async () => JSON.parse(await readFile(herdrStatePath, 'utf8')) as HerdrFixtureState
  const readCalls = async () => (await readFile(herdrLogPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
  const tick = async (session: DaemonSession) => {
    await session.readInputs()
    await session.observeTasks()
    const decision = await session.nextDecision()
    await session.dispatch(decision)
    return decision
  }
  const restore = async () => {
    if (priorPath === undefined) delete process.env['PATH']; else process.env['PATH'] = priorPath
    if (priorState === undefined) delete process.env['FAKE_HERDR_STATE']; else process.env['FAKE_HERDR_STATE'] = priorState
    if (priorLog === undefined) delete process.env['FAKE_HERDR_LOG']; else process.env['FAKE_HERDR_LOG'] = priorLog
    if (priorXdg === undefined) delete process.env['XDG_STATE_HOME']; else process.env['XDG_STATE_HOME'] = priorXdg
    await rm(scratch, { recursive: true, force: true })
  }
  return {
    open, addRow, setHerdr, readHerdr, readCalls, tick, restore,
    advance: (minutes: number) => { now += minutes * MINUTE },
    now: () => now,
  }
}

it('never nudges or abandons a moving long-run pane through the real daemon boot entry', async () => {
  const fx = await setupDaemon('moving-pane', { panes: [], screen: '› Working step 0', status: 'idle', failRead: false })
  let session: DaemonSession | undefined
  try {
    await fx.addRow('long-moving')
    session = await fx.open()
    await fx.tick(session)
    expect(session.state.running).toHaveLength(1)

    for (let step = 1; step <= 8; step += 1) {
      fx.advance(10)
      await fx.setHerdr({ screen: `› Working step ${step}` })
      await fx.tick(session)
    }

    const events = await session.log.events()
    expect(lastSignalOf(session.state, taskId('long-moving'))).toEqual({
      kind: 'pane-painted', at: instant(fx.now()),
    })
    expect(events.some((event) => event.kind === 'task.nudged')).toBe(false)
    expect(events.some((event) => event.kind === 'task.abandoned')).toBe(false)
    expect(session.state.running).toHaveLength(1)
  } finally {
    await session?.close()
    await fx.restore()
  }
})

it('never nudges or abandons a static-working pane when Herdr reports agent_status working', async () => {
  const fx = await setupDaemon('static-working', { panes: [], screen: '› Compiling quietly...', status: 'working', failRead: false })
  let session: DaemonSession | undefined
  try {
    await fx.addRow('long-static-working')
    session = await fx.open()
    await fx.tick(session)
    expect(session.state.running).toHaveLength(1)

    for (let step = 1; step <= 8; step += 1) {
      fx.advance(10)
      await fx.tick(session)
    }

    const events = await session.log.events()
    expect(events.some((event) => event.kind === 'signal.seen' && event.signal.kind === 'went-working')).toBe(true)
    expect(events.some((event) => event.kind === 'task.nudged')).toBe(false)
    expect(events.some((event) => event.kind === 'task.abandoned')).toBe(false)
    expect(session.state.running).toHaveLength(1)
  } finally {
    await session?.close()
    await fx.restore()
  }
})

it('nudges, abandons, cleans up an idle pane, and treats an unobservable pane as unverified', async () => {
  const fx = await setupDaemon('idle-unobservable', { panes: [], screen: '› Idle prompt', status: 'idle', failRead: false })
  let session: DaemonSession | undefined
  try {
    await fx.addRow('quiet-row', 'shared-lock')
    session = await fx.open()
    await fx.tick(session)
    expect(session.state.running).toHaveLength(1)

    // A failed read supplies no evidence of quiet, even past the normal nudge time.
    fx.advance(21)
    await fx.setHerdr({ failRead: true })
    await fx.tick(session)
    await fx.tick(session)
    const afterFault = await session.log.events()
    expect(afterFault.filter((event) => event.kind === 'daemon.fault_observed' && event.operation === 'pane observation')).toHaveLength(1)
    expect(afterFault.some((event) => event.kind === 'signal.seen' || event.kind === 'task.nudged')).toBe(false)
    expect(session.state.fault).toBeNull()

    // Once the idle screen can be read again, the normal nudge and cleanup apply.
    await fx.setHerdr({ failRead: false })
    await fx.tick(session)
    expect((await session.log.events()).filter((event) => event.kind === 'task.nudged')).toHaveLength(1)

    fx.advance(21)
    await fx.tick(session)
    const events = await session.log.events()
    expect(events).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: taskId('quiet-row'), why: 'quiet-after-nudge' }))
    expect((await fx.readHerdr()).panes).toEqual([])
    expect(session.state.locks).toEqual([])
  } finally {
    await session?.close()
    await fx.restore()
  }
})

it('starts a row in another pool while a running pane stays unreadable', async () => {
  const fx = await setupDaemon('unreadable-pane', { panes: [], screen: '› Idle prompt', status: 'idle', failRead: false })
  let session: DaemonSession | undefined
  try {
    await fx.addRow('unreadable-row', 'first-lock')
    session = await fx.open()
    await fx.tick(session)
    const first = session.state.running[0]!
    expect(first.task.id).toBe('unreadable-row')
    await fx.setHerdr({ unreadablePane: first.pane })
    await fx.addRow('independent-row', 'second-lock', 'secondary')
    fx.advance(21)
    await fx.tick(session)
    await fx.tick(session)

    const events = await session.log.events()
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'daemon.fault_observed', operation: 'pane observation', task: taskId('unreadable-row'),
    }))
    expect(events.some((event) => (event.kind === 'signal.seen' || event.kind === 'task.nudged') && event.task === first.task.id)).toBe(false)
    expect(session.state.fault).toBeNull()
    expect(session.state.running).toContainEqual(expect.objectContaining({
      task: expect.objectContaining({ id: 'independent-row' }), pool: 'secondary',
    }))
    expect(session.state.running).toContainEqual(first)
  } finally {
    await session?.close()
    await fx.restore()
  }
})

it('recovers quiet-after-nudge and closes the pane after a daemon restart without false paints', async () => {
  const fx = await setupDaemon('restart-recovery', { panes: [], screen: '› Idle prompt', status: 'idle', failRead: false })
  let first: DaemonSession | undefined
  let second: DaemonSession | undefined
  try {
    await fx.addRow('resumed-row', 'repo-lock')
    first = await fx.open()
    await fx.tick(first)
    expect(first.state.running).toHaveLength(1)
    if (first.state.locks.length === 0) {
      const origin = { kind: 'core', rule: ruleId('daemon-test-start') } as const
      await first.log.append({ at: instant(fx.now()), kind: 'lock.taken', lock: lockId('repo-lock'), task: taskId('resumed-row'), origin, causedBy: null })
    }
    fx.advance(21)
    await fx.tick(first)
    expect((await first.log.events()).filter((event) => event.kind === 'task.nudged')).toHaveLength(1)
    await first.close()
    first = undefined

    // Restart daemon with fresh in-memory supervision and empty workspaces map.
    second = await fx.open()
    fx.advance(10)
    await fx.tick(second)
    expect((await second.log.events()).some((event) => event.kind === 'signal.seen')).toBe(false)

    fx.advance(11)
    await fx.tick(second)
    const events = await second.log.events()
    expect(events.filter((event) => event.kind === 'task.nudged')).toHaveLength(1)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: taskId('resumed-row'), why: 'quiet-after-nudge' }))
    expect(events).toContainEqual(expect.objectContaining({ kind: 'lock.released', task: taskId('resumed-row'), lock: lockId('repo-lock') }))
    expect((await fx.readHerdr()).panes).toEqual([])
    expect(await fx.readCalls()).toContainEqual(['pane', 'close', 'pane-resumed-row'])
  } finally {
    await second?.close()
    await first?.close()
    await fx.restore()
  }
})
