import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { lockId, runId, taskId } from '../../../packages/deciding/src/index.js'
import type { Decided } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { bootedAt, claimBoot } from '../src/row-locks.js'

// These earlier-boot fixtures exercise the wall-time fallback on hosts without a kernel identity.
vi.mock('../../../packages/locks/src/holder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../packages/locks/src/holder.js')>()
  return { ...actual, systemProbe: { alive: actual.pidAlive, startedAt: actual.processStartedAt } }
})

// a row's `lock` holds across every lane on the machine. Two real daemon runs (`boot`, two run
// names, two lanes) share one locks folder and one fake `herdr`; each queue holds one row on the same lock.
// Each test drives the ticks in the order `bin.ts` polls them, and waits on log events, never on wall time.

const START = 1_800_000_000_000
/** A boot a day before this one: a fake boot id that names no boot of this machine. */
const LAST_BOOT = (): number => bootedAt() - 24 * 60 * 60 * 1000
const LOCK = 'shared-repo'
const LOCK_FILE = 'row-shared-repo.json'

const fakeHerdrSource = String.raw`import { appendFile, readFile, writeFile } from 'node:fs/promises'
const statePath = process.env['FAKE_HERDR_STATE']!
const logPath = process.env['FAKE_HERDR_LOG']!
const rawArgs = process.argv.slice(2)
const args = rawArgs[0] === '--session' ? rawArgs.slice(2) : rawArgs
const state = JSON.parse(await readFile(statePath, 'utf8')) as { panes: string[]; screen: string }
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
  out({ result: { panes: state.panes.map((pane_id) => ({ pane_id })) } })
} else if (area === 'pane' && action === 'read') {
  out({ result: { text: state.screen } })
} else if (area === 'pane' && action === 'close') {
  state.panes = state.panes.filter((pane) => pane !== target)
  await writeFile(statePath, JSON.stringify(state))
  out({ result: {} })
} else if (area === 'agent' && action === 'get') {
  out({ result: { agent: { name: target, agent_status: 'idle' } } })
} else {
  out({ result: {} })
}
`

type Lane = { readonly instance: string; readonly lane: string; readonly run: string; readonly row: string; readonly at: string }

const A: Lane = { instance: 'nova', lane: 'night', run: 'run-a', row: 'a-row', at: '23:00' }
const B: Lane = { instance: 'luna', lane: 'noon', run: 'run-b', row: 'b-row', at: '01:00' }

/** The pid of a process that has already exited. */
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (child.pid === undefined) throw new Error('no child spawned')
  return child.pid
}

/** A lock file's holder, its label read apart from the boot it was taken in. */
async function holderOf(lockFile: string) {
  let held: { instance: string; pid: number; token: string }
  try { held = JSON.parse(await readFile(lockFile, 'utf8')) as typeof held }
  catch { return null }
  const { label, boot } = claimBoot(held.instance)
  return { ...held, instance: label, boot }
}

/** Stamp a lock file with another boot, and leave its pid and start time naming a live process. */
async function restamp(lockFile: string, boot: number): Promise<void> {
  const held = JSON.parse(await readFile(lockFile, 'utf8')) as Record<string, unknown> & { instance: string }
  await writeFile(lockFile, JSON.stringify({ ...held, instance: `${claimBoot(held.instance).label}#boot=${boot}` }))
}

let scratch = ''
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'positronic-row-lock-machine-')) })
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(scratch, { recursive: true, force: true })
})

async function machine(lock = LOCK, lockName = LOCK_FILE) {
  const state = join(scratch, 'state')
  const bin = join(scratch, 'bin')
  const herdrState = join(scratch, 'herdr-state.json')
  const herdrLog = join(scratch, 'herdr-calls.jsonl')
  await Promise.all([mkdir(state), mkdir(bin)])
  await Promise.all([
    writeFile(herdrState, JSON.stringify({ panes: [], screen: '› Working step 0' })),
    writeFile(herdrLog, ''),
    writeFile(join(scratch, 'fake-herdr.ts'), fakeHerdrSource),
  ])
  const shim = join(bin, 'herdr')
  await writeFile(shim, `#!/bin/sh\nexec node --experimental-strip-types "${join(scratch, 'fake-herdr.ts')}" "$@"\n`)
  await chmod(shim, 0o755)
  vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`)
  vi.stubEnv('FAKE_HERDR_STATE', herdrState)
  vi.stubEnv('FAKE_HERDR_LOG', herdrLog)
  // `defaultLocksRoot` reads this: the row locks and the daemon's own claims share one folder.
  vi.stubEnv('XDG_STATE_HOME', state)
  const locksRoot = join(state, 'positronic', 'machine', 'locks')
  const lockFile = join(locksRoot, 'resources', lockName)

  const setups = new Map<string, { folder: string; home: string; cwd: string }>()
  const addRow = (lane: Lane, row: string, cwd: string) => writeFile(join(state, 'positronic', lane.instance, 'control', `add-${row}.json`), JSON.stringify({
    kind: 'add', runId: lane.run, origin: { kind: 'human', via: 'cli' },
    task: { id: row, budget: 5, minutes: 360, lock, cwd, brief: `Work on ${row}.` },
  }))
  const prepare = async (lane: Lane) => {
    const home = join(scratch, `home-${lane.instance}`)
    const folder = join(scratch, `instance-${lane.instance}`)
    const cwd = join(scratch, `work-${lane.instance}`, LOCK)
    await Promise.all([mkdir(home), mkdir(folder), mkdir(cwd, { recursive: true })])
    const answers = [lane.instance, folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: lane.lane, at: lane.at, on: true })
    await writeConfig(config)
    const control = join(state, 'positronic', lane.instance, 'control')
    await mkdir(control, { recursive: true })
    await addRow(lane, lane.row, cwd)
    setups.set(lane.run, { folder, home, cwd })
  }
  const open = (lane: Lane): Promise<DaemonSession> => {
    const setup = setups.get(lane.run)!
    return boot(['--config', setup.folder, '--lane', lane.lane, '--run', lane.run],
      { HOME: setup.home, XDG_STATE_HOME: state },
      { locks: machineLocks({ instance: lane.instance, root: locksRoot }), now: () => START })
  }
  /** One daemon tick as `bin.ts` polls it. */
  const tick = async (session: DaemonSession): Promise<Decided> => {
    await session.readInputs()
    await session.observeTasks()
    const decision = await session.nextDecision()
    await session.dispatch(decision)
    return decision
  }
  const finish = async (lane: Lane) => {
    const path = join(state, 'positronic', lane.instance, 'sentinels', `${lane.row}.json`)
    await mkdir(join(state, 'positronic', lane.instance, 'sentinels'), { recursive: true })
    await writeFile(path, JSON.stringify({
      task: lane.row, finished_at: new Date(START).toISOString(), elapsed_minutes: 1, status: 'done',
      outcome: 'Finished the row.', next: null, produced: [],
      checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read it.' }],
    }))
    // The daemon clock is fixed at START; a sentinel older than the row's start is ignored.
    const later = new Date(START + 60_000)
    await utimes(path, later, later)
  }
  const herdr = async () => JSON.parse(await readFile(herdrState, 'utf8')) as { panes: string[]; screen: string }
  const calls = async () => (await readFile(herdrLog, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
  const startedPanes = async () => (await calls()).filter((call) => call[0] === 'workspace' && call[1] === 'create')
    .map((call) => call[call.indexOf('--label') + 1])
  const setPanes = async (panes: string[]) => writeFile(herdrState, JSON.stringify({ ...(await herdr()), panes }))
  const heldBy = () => holderOf(lockFile)
  const killHolder = async () => {
    const held = JSON.parse(await readFile(lockFile, 'utf8')) as Record<string, unknown>
    await writeFile(lockFile, JSON.stringify({ ...held, pid: deadPid() }))
  }
  const rebootHolder = (boot: number) => restamp(lockFile, boot)
  return { prepare, addRow, setups, open, tick, finish, herdr, calls, startedPanes, setPanes, heldBy, killHolder, rebootHolder, lockFile }
}

const kinds = async (session: DaemonSession) => (await session.log.events()).map((event) => event.kind)

it('takes a machine lock for a row, refuses a second run on the same lock, and hands it over when the first row ends', async () => {
  const fx = await machine()
  await Promise.all([fx.prepare(A), fx.prepare(B)])
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    // (a) Run A starts its row and takes the lock.
    await fx.tick(a)
    expect(a.state.running.map((row) => row.task.id)).toEqual([taskId(A.row)])
    const taken = (await a.log.events()).filter((event) => event.kind === 'lock.taken')
    expect(taken).toMatchObject([{ lock: lockId(LOCK), task: taskId(A.row) }])
    expect(await fx.heldBy()).toMatchObject({ instance: `${A.run}/${A.row}` })

    // (b) Run B asks on its next tick: its row stays queued, the pane never starts, and the log says whose lock it is.
    await fx.tick(b)
    expect(b.state.running).toEqual([])
    expect(b.state.queue.map((row) => row.id)).toEqual([taskId(B.row)])
    expect(await fx.startedPanes()).toEqual([A.row])
    const elsewhere = (await b.log.events()).filter((event) => event.kind === 'lock.elsewhere')
    expect(elsewhere).toMatchObject([{ holds: [{ lock: lockId(LOCK), task: taskId(A.row), run: runId(A.run) }] }])
    const refused = await fx.tick(b)
    expect(JSON.stringify(refused.events)).toContain('lock-held')
    expect(refused.commands.filter((command) => command.kind === 'start-task')).toEqual([])
    // `lock.elsewhere` is written once per change, not once per tick.
    await fx.tick(b)
    expect((await b.log.events()).filter((event) => event.kind === 'lock.elsewhere')).toHaveLength(1)
    expect(await fx.startedPanes()).toEqual([A.row])

    // (c) Run A's row ends on a done sentinel: the lock file goes and A says so; B starts on its next tick.
    await fx.finish(A)
    await fx.tick(a)
    expect(a.state.running).toEqual([])
    expect(await fx.heldBy()).toBeNull()
    expect(await kinds(a)).toContain('lock.released')
    expect(a.state.locks).toEqual([])
    await fx.tick(b)
    expect(b.state.running.map((row) => row.task.id)).toEqual([taskId(B.row)])
    expect((await b.log.events()).filter((event) => event.kind === 'lock.taken')).toMatchObject([{ lock: lockId(LOCK), task: taskId(B.row) }])
    expect(b.state.locks).toEqual([{ lock: lockId(LOCK), by: taskId(B.row) }])
    expect(await fx.heldBy()).toMatchObject({ instance: `${B.run}/${B.row}` })
    expect(await fx.startedPanes()).toEqual([A.row, B.row])
  } finally {
    await b.close()
    await a.close()
  }
})

it('takes the lock over from a holder whose process is dead, and starts the waiting row', async () => {
  const fx = await machine()
  await Promise.all([fx.prepare(A), fx.prepare(B)])
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await fx.tick(a)
    await fx.tick(b)
    expect(b.state.running).toEqual([])
    expect(b.state.locks).toMatchObject([{ lock: lockId(LOCK), by: taskId(A.row), run: runId(A.run) }])

    await fx.killHolder()
    await fx.tick(b)

    expect(b.state.running.map((row) => row.task.id)).toEqual([taskId(B.row)])
    expect(b.state.locks).toEqual([{ lock: lockId(LOCK), by: taskId(B.row) }])
    expect(await fx.heldBy()).toMatchObject({ instance: `${B.run}/${B.row}` })
  } finally {
    await b.close()
    await a.close()
  }
})

it('starts at once over a lock file a dead process left behind', async () => {
  const fx = await machine()
  await Promise.all([fx.prepare(A), fx.prepare(B)])
  const a = await fx.open(A)
  try {
    await fx.tick(a)
    await fx.killHolder()
    await a.close()
    const b = await fx.open(B)
    try {
      await fx.tick(b)
      expect(b.state.running.map((row) => row.task.id)).toEqual([taskId(B.row)])
      expect(await kinds(b)).not.toContain('lock.elsewhere')
    } finally {
      await b.close()
    }
  } finally {
    await a.close()
  }
})

it('releases the lock when a running row is abandoned', async () => {
  const fx = await machine()
  await Promise.all([fx.prepare(A), fx.prepare(B)])
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await fx.tick(a)
    expect(await fx.heldBy()).not.toBeNull()

    // The pane closes under the row: the daemon abandons it as `pane-closed`.
    await fx.setPanes([])
    await fx.tick(a)

    const events = await a.log.events()
    expect(events).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: taskId(A.row), why: 'pane-closed' }))
    expect(events).toContainEqual(expect.objectContaining({ kind: 'lock.released', task: taskId(A.row), lock: lockId(LOCK) }))
    expect(await fx.heldBy()).toBeNull()

    await fx.tick(b)
    expect(b.state.running.map((row) => row.task.id)).toEqual([taskId(B.row)])
  } finally {
    await b.close()
    await a.close()
  }
})

it('holds the lock again after a restart for a row still running, and drops it for a row that ended meanwhile', async () => {
  const fx = await machine()
  await Promise.all([fx.prepare(A), fx.prepare(B)])
  const first = await fx.open(A)
  await fx.tick(first)
  expect(first.state.locks).toEqual([{ lock: lockId(LOCK), by: taskId(A.row) }])
  const before = await fx.heldBy()
  // The daemon dies holding the lock: its process is gone and its log keeps `lock.taken`.
  await first.close()
  await fx.killHolder()

  const second = await fx.open(A)
  try {
    await fx.tick(second)
    expect(second.state.running.map((row) => row.task.id)).toEqual([taskId(A.row)])
    const after = await fx.heldBy()
    expect(after).toMatchObject({ instance: `${A.run}/${A.row}`, pid: process.pid })
    expect(after?.token).not.toBe(before?.token)
    expect((await second.log.events()).filter((event) => event.kind === 'lock.released')).toEqual([])

    // A second daemon on another lane still cannot start its row.
    const b = await fx.open(B)
    try {
      await fx.tick(b)
      expect(b.state.running).toEqual([])
      expect(await fx.startedPanes()).toEqual([A.row])
    } finally {
      await b.close()
    }

    // Down again; the row ends while no daemon runs. The next boot releases what the log still holds.
    await second.close()
    await fx.killHolder()
    await fx.finish(A)
    const third = await fx.open(A)
    try {
      await fx.tick(third)
      expect(third.state.running).toEqual([])
      expect(third.state.locks).toEqual([])
      expect(await kinds(third)).toContain('lock.released')
      expect(await fx.heldBy()).toBeNull()
    } finally {
      await third.close()
    }
  } finally {
    await second.close()
  }
})

it('holds a `resource:` lock under its own name, so two lanes take turns on it', async () => {
  const fx = await machine('resource:gpu', 'gpu.json')
  await Promise.all([fx.prepare(A), fx.prepare(B)])
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await fx.tick(a)
    expect(await fx.heldBy()).toMatchObject({ instance: `${A.run}/${A.row}` })
    await fx.tick(b)
    expect(b.state.running).toEqual([])
    expect((await b.log.events()).filter((event) => event.kind === 'lock.elsewhere')).toMatchObject([
      { holds: [{ lock: lockId('resource:gpu'), task: taskId(A.row), run: runId(A.run) }] },
    ])
    expect(JSON.stringify((await fx.tick(b)).events)).toContain('lock-held')

    await fx.finish(A)
    await fx.tick(a)
    await fx.tick(b)
    expect(b.state.running.map((row) => row.task.id)).toEqual([taskId(B.row)])
  } finally {
    await b.close()
    await a.close()
  }
})

it('starts a second row on the same lock in one run only after the first ends', async () => {
  const fx = await machine()
  await fx.prepare(A)
  await fx.addRow(A, 'a2-row', fx.setups.get(A.run)!.cwd)
  const a = await fx.open(A)
  try {
    await fx.tick(a)
    await fx.tick(a)
    expect(a.state.running).toHaveLength(1)
    const first = a.state.running[0]!.task.id
    const second = first === taskId(A.row) ? taskId('a2-row') : taskId(A.row)
    expect(await fx.startedPanes()).toEqual([String(first)])

    const sentinel: Lane = { ...A, row: String(first) }
    await fx.finish(sentinel)
    await fx.tick(a)
    await fx.tick(a)
    expect(a.state.running.map((row) => row.task.id)).toEqual([second])
    expect(await fx.startedPanes()).toEqual([String(first), String(second)])
  } finally {
    await a.close()
  }
})

it('releases a claim taken in another boot whatever its pid answers, and keeps one taken in this boot', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const fx = await machine()
  await Promise.all([fx.prepare(A), fx.prepare(B)])

  // Run A takes the lock and its daemon goes. The file it leaves names this test's own live pid and start time,
  // so by pid alone its holder is alive: the pid a stranger draws after a reboot.
  const a = await fx.open(A)
  await fx.tick(a)
  await a.close()
  const left = await fx.heldBy()
  expect(left).toMatchObject({ instance: `${A.run}/${A.row}`, pid: process.pid })
  expect(Math.abs(left!.boot! - bootedAt())).toBeLessThan(60_000)

  const b = await fx.open(B)
  try {
    // (a) Taken in this boot: the claim stands, B's row stays queued and the log names A's run.
    await fx.tick(b)
    expect(b.state.running).toEqual([])
    expect((await fx.heldBy())?.token).toBe(left!.token)
    expect((await b.log.events()).filter((event) => event.kind === 'lock.elsewhere'))
      .toMatchObject([{ holds: [{ lock: lockId(LOCK), task: taskId(A.row), run: runId(A.run) }] }])
    expect(stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('released row lock'))).toEqual([])

    // A boot later than this one can only be a clock error: the claim stands.
    await fx.rebootHolder(bootedAt() + 24 * 60 * 60 * 1000)
    await fx.tick(b)
    expect(b.state.running).toEqual([])
    expect((await fx.heldBy())?.token).toBe(left!.token)

    // (b) The same claim stamped with a fake earlier boot id: stale. B releases it with a log line and starts its row.
    const lastBoot = LAST_BOOT()
    await fx.rebootHolder(lastBoot)
    await fx.tick(b)
    expect(b.state.running.map((row) => row.task.id)).toEqual([taskId(B.row)])
    expect(await fx.heldBy()).toMatchObject({ instance: `${B.run}/${B.row}`, pid: process.pid })
    const lines = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('released row lock'))
    expect(lines).toEqual([
      expect.stringContaining(`released row lock row-${LOCK} held by ${A.run}/${A.row} (pid ${process.pid}) from boot ${new Date(lastBoot).toISOString()}`),
    ])
  } finally {
    await b.close()
    stderr.mockRestore()
  }
})

it('takes its own lock back after a reboot, though the pid the old claim names answers', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const fx = await machine()
  await fx.prepare(A)
  const first = await fx.open(A)
  await fx.tick(first)
  const before = await fx.heldBy()
  await first.close()
  await fx.rebootHolder(LAST_BOOT())

  const second = await fx.open(A)
  try {
    await fx.tick(second)
    expect(second.state.running.map((row) => row.task.id)).toEqual([taskId(A.row)])
    const after = await fx.heldBy()
    expect(after).toMatchObject({ instance: `${A.run}/${A.row}`, pid: process.pid })
    expect(after?.token).not.toBe(before?.token)
    expect(Math.abs(after!.boot! - bootedAt())).toBeLessThan(60_000)
    expect(stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('released row lock'))).toHaveLength(1)
  } finally {
    await second.close()
    stderr.mockRestore()
  }
})
