/**
 * Conflict row G, local model server half: `pi` panes on one Ollama server take
 * turns under a machine resource lock (proposal 007, row G).
 *
 * Two real daemon runs (`boot`, two instances) share one machine lock folder.
 * FIXTURE EVIDENCE: Herdr is a shell stand-in that records its calls, so no
 * `pi` and no Ollama server is reached; what is proved is which panes the
 * daemons open, and when. The real `pi` adapter reads no pane yet, so a
 * running `pi` row is logged as unread and ends only by its sentinel.
 */

import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { instant, paneId, taskId } from '../../../../packages/deciding/src/index.js'
import { defaultLocksRoot, machineLocks, modelServerLocksRoot } from '../../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { boot } from '../../src/main.js'
import type { DaemonSession } from '../../src/main.js'
import { MODEL_SERVER_HOLD } from '../../src/model-server.js'
import { row, simulation } from '../fixtures/weekly.js'

const machineName = vi.hoisted(() => ({ current: 'machine-a' }))
/** The id under the name: it follows the name to another machine, and stays when `id` is set and the name changes. */
const machineId = vi.hoisted(() => ({ current: undefined as string | null | undefined }))
vi.mock(import('node:os'), async (original) => ({
  ...await original(),
  hostname: () => machineName.current,
}))
vi.mock(import('../../../../packages/locks/src/machine-id.js'), async (original) => ({
  ...await original(),
  machineId: async () => machineId.current === undefined ? `id-of-${machineName.current}` : machineId.current,
}))

const START = 1_800_000_000_000

const FAKE_HERDR = [
  '#!/bin/sh',
  'printf "%s\\n" "$*" >> "$G_HERDR_LOG"',
  'for word in "$@"; do label=$word; [ "$previous" = --label ] && break; previous=$word; done',
  'case " $* " in',
  '  *" workspace create "*) printf \'{"result":{"workspace":{"workspace_id":"ws-%s"},"root_pane":{"pane_id":"pane-%s"}}}\' "$label" "$label" ;;',
  '  *" pane list "*) printf \'{"result":{"panes":[{"pane_id":"pane-a-one"},{"pane_id":"pane-a-two"},{"pane_id":"pane-b-one"}]}}\' ;;',
  '  *" pane read "*) printf \'{"result":{"text":"Working step 0"}}\' ;;',
  '  *" agent get "*) printf \'{"result":{"agent":{"agent_status":"working"}}}\' ;;',
  '  *) printf \'{"result":{}}\' ;;',
  'esac',
  '',
].join('\n')

type Instance = { readonly name: string; readonly run: string }
const A: Instance = { name: 'nova', run: 'run-a' }
const B: Instance = { name: 'luna', run: 'run-b' }

/** The pid of a process that has already exited. */
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (child.pid === undefined) throw new Error('no child spawned')
  return child.pid
}

let scratch = ''
let clock = START
beforeEach(async () => { machineName.current = 'machine-a'; machineId.current = undefined; clock = START; scratch = await mkdtemp(join(tmpdir(), 'positronic-model-server-')) })
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(scratch, { recursive: true, force: true })
})

async function machine() {
  const state = join(scratch, 'state')
  const bin = join(scratch, 'bin')
  const herdrLog = join(scratch, 'herdr-calls.log')
  await Promise.all([mkdir(state), mkdir(bin)])
  await Promise.all([writeFile(join(bin, 'herdr'), FAKE_HERDR), writeFile(herdrLog, '')])
  await chmod(join(bin, 'herdr'), 0o755)
  vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`)
  vi.stubEnv('G_HERDR_LOG', herdrLog)
  vi.stubEnv('XDG_STATE_HOME', state)
  vi.stubEnv('OLLAMA_HOST', '')
  const stateLocks = join(state, 'positronic', 'machine', 'locks')
  const locksRoot = modelServerLocksRoot(stateLocks)
  const folder = (who: Instance) => join(scratch, `instance-${who.name}`)

  /** An instance whose night lane holds one `pi` row for each name, on the server `host` names. */
  const prepare = async (who: Instance, rows: readonly string[], host?: string, first: readonly object[] = []) => {
    const pi = { kind: 'pi', model: 'qwen3', ...(host === undefined ? {} : { env: { OLLAMA_HOST: host } }) }
    const home = join(scratch, `home-${who.name}`)
    await Promise.all([mkdir(home), mkdir(folder(who))])
    const answers = [who.name, folder(who), 'codex', '', '']
    const config = await questions(async () => answers.shift() ?? '', home)
    config.lanes.push({ name: 'night', at: '23:00', on: true })
    // A row's runner list is a fallback chain only under a `taskAgents` table.
    await writeConfig(first.length === 0 ? config : { ...config, taskAgents: { default: {}, byClass: {} } })
    const control = join(state, 'positronic', who.name, 'control')
    await mkdir(control, { recursive: true })
    for (const row of rows) {
      await writeFile(join(control, `add-${row}.json`), JSON.stringify({
        kind: 'add', runId: who.run, origin: { kind: 'human', via: 'cli' },
        task: {
          id: row, budget: 5, minutes: 360, lock: null, cwd: folder(who), brief: `Work on ${row}.`,
          agent: first.length === 0 ? pi : [...first, pi],
        },
      }))
    }
  }
  /** The night lane's run, or with `deadline` a scheduled run that ends once its queue closes. */
  const open = (who: Instance, deadline?: number): Promise<DaemonSession> =>
    boot(['--config', folder(who), '--lane', 'night', '--run', who.run],
      { HOME: join(scratch, `home-${who.name}`), XDG_STATE_HOME: state },
      {
        locks: machineLocks({ instance: who.name, root: locksRoot }), now: () => clock,
        ...(deadline === undefined ? {} : {
          scheduled: { title: 'one-shot', deadline: instant(deadline), concurrency: 1, claimLane: 'night', poolCaps: { pi: 1 } },
        }),
      })
  const finish = async (who: Instance, row: string) => {
    const path = join(state, 'positronic', who.name, 'sentinels', `${row}.json`)
    await mkdir(join(state, 'positronic', who.name, 'sentinels'), { recursive: true })
    await writeFile(path, JSON.stringify({
      task: row, finished_at: new Date(START).toISOString(), elapsed_minutes: 1, status: 'done',
      outcome: 'Finished the row.', next: null, produced: [],
      checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read it.' }],
    }))
    const later = new Date(START + 60_000)
    await utimes(path, later, later)
  }
  const opened = async () => (await readFile(herdrLog, 'utf8')).split('\n').filter((call) => call.includes('workspace create'))
    .map((call) => /--label (\S+)/.exec(call)?.[1])
  const lockFile = (server: string, root = locksRoot) => join(root, 'resources', `ollama-${server}.json`)
  /** The holder of the lock on `server`, or null. */
  const holder = async (server: string) => {
    try { return JSON.parse(await readFile(lockFile(server), 'utf8')) as { instance: string; pid: number } }
    catch { return null }
  }
  /** Leave the claim as a daemon that has exited leaves it. */
  const orphan = async (server: string) => writeFile(lockFile(server), JSON.stringify({ ...(await holder(server)), pid: deadPid() }))
  const differentHostPid = async (server: string) => {
    const file = join(modelServerLocksRoot(stateLocks, null), 'resources', `ollama-${server}.json`)
    const record = JSON.parse(await readFile(file, 'utf8')) as { instance: string; pid: number }
    await writeFile(file, JSON.stringify({ ...record, pid: deadPid(), instance: record.instance.replace(/#boot=\d+$/, '#boot=1') }))
  }
  /** Leave the claim on a server both machines reach as a daemon that has exited leaves it. */
  const orphanShared = async (server: string) => {
    const file = lockFile(server, modelServerLocksRoot(stateLocks, null))
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')) as object, pid: deadPid() }))
  }
  return { prepare, open, finish, opened, holder, orphan, orphanShared, differentHostPid }
}

/** One daemon tick as `bin.ts` polls it. */
const tick = async (session: DaemonSession) => {
  await session.readInputs()
  await session.observeTasks()
  await session.dispatch(await session.nextDecision())
}

const running = (session: DaemonSession) => session.state.running.map((row) => String(row.task.id))
const held = (session: DaemonSession) => (session.state.heldRows ?? []).map((row) => ({ task: String(row.task), why: row.why }))

it('starts one pi pane at a time on one server, across two runs', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one', 'a-two'])
  await fx.prepare(B, ['b-one'], 'http://localhost:11434/')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    // Both runs decide to start before either has started: only the lock can keep the second pane shut.
    await a.readInputs()
    await b.readInputs()
    const first = await a.nextDecision()
    const second = await b.nextDecision()
    await a.dispatch(first)
    await b.dispatch(second)
    expect([running(a), running(b)]).toEqual([['a-one'], []])
    expect((await fx.holder('127.0.0.1-11434'))?.instance).toContain('run-a/a-one')

    // From then on the waiting rows are held, so they take no seat.
    await tick(b)
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])
    await tick(a)
    expect(held(a)).toEqual([{ task: 'a-two', why: MODEL_SERVER_HOLD }])
    expect(await fx.opened()).toEqual(['a-one'])

    // The first row ends: the same tick gives the server to A's second row, and B's row still waits.
    await fx.finish(A, 'a-one')
    await tick(a)
    expect(running(a)).toEqual(['a-two'])
    expect(held(a)).toEqual([])
    expect((await fx.holder('127.0.0.1-11434'))?.instance).toContain('run-a/a-two')
    await tick(b)
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])
    expect(await fx.opened()).toEqual(['a-one', 'a-two'])

    // That row ends too: the server is free and B's row takes it.
    await fx.finish(A, 'a-two')
    await tick(a)
    expect(await fx.holder('127.0.0.1-11434')).toBeNull()
    await tick(b)
    expect(running(b)).toEqual(['b-one'])
    expect(held(b)).toEqual([])
    expect(await fx.opened()).toEqual(['a-one', 'a-two', 'b-one'])
  } finally {
    await a.close()
    await b.close()
  }
})

it('shares a remote endpoint across hosts at dispatch and while gating queued rows', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'], 'http://model.example.invalid:11434/')
  await fx.prepare(B, ['b-one'], 'model.example.invalid:11434')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await a.readInputs()
    await b.readInputs()
    const first = await a.nextDecision()
    const second = await b.nextDecision()
    await a.dispatch(first)
    machineName.current = 'machine-b'
    await b.dispatch(second)
    expect([running(a), running(b)]).toEqual([['a-one'], []])
    // B sees neither a live local PID nor its own boot time for the remote holder.
    await fx.differentHostPid('model.example.invalid-11434')
    await tick(b)
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])
    expect(await fx.opened()).toEqual(['a-one'])

    machineName.current = 'machine-a'
    await fx.finish(A, 'a-one')
    await tick(a)
    machineName.current = 'machine-b'
    await tick(b)
    expect(running(b)).toEqual(['b-one'])
    expect(held(b)).toEqual([])
  } finally {
    await a.close()
    await b.close()
  }
})

it.each([
  ['clears a dead daemon\'s claim on a remote server after a host rename', 'one-machine', 'machine-b', ['b-one']],
  ['keeps a claim from another host when the system gives no machine id', null, 'machine-b', []],
  ['clears a dead claim from its own hostname when the system gives no machine id', null, 'machine-a', ['b-one']],
] as const)('%s', async (_what, id, renamed, expected) => {
  const fx = await machine()
  machineId.current = id
  await fx.prepare(A, ['a-one'], 'model.example.invalid')
  await fx.prepare(B, ['b-one'], 'model.example.invalid')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await tick(a)
    expect(running(a)).toEqual(['a-one'])
    await fx.orphanShared('model.example.invalid-11434')
    machineName.current = renamed
    await tick(b)
    expect(running(b)).toEqual(expected)
    expect(held(b)).toEqual(expected.length > 0 ? [] : [{ task: 'b-one', why: MODEL_SERVER_HOLD }])
  } finally {
    await a.close()
    await b.close()
  }
})

it('clears a dead claim an older daemon left under this hostname, with no machine id in it', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'], 'model.example.invalid')
  await fx.prepare(B, ['b-one'], 'model.example.invalid')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    machineId.current = null
    await tick(a)
    await fx.orphanShared('model.example.invalid-11434')
    machineId.current = 'one-machine'
    await tick(b)
    expect(running(b)).toEqual(['b-one'])
  } finally {
    await a.close()
    await b.close()
  }
})

it('keeps a claim from another machine that has the same hostname', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'], 'model.example.invalid')
  await fx.prepare(B, ['b-one'], 'model.example.invalid')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    machineId.current = 'first'
    await tick(a)
    await fx.orphanShared('model.example.invalid-11434')
    machineId.current = 'second'
    await tick(b)
    expect(running(b)).toEqual([])
  } finally {
    await a.close()
    await b.close()
  }
})

it('keeps loopback endpoints on different hosts independent', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'], '127.0.0.2')
  await fx.prepare(B, ['b-one'], '127.0.0.2')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await tick(a)
    machineName.current = 'machine-b'
    await tick(b)
    expect([running(a), running(b)]).toEqual([['a-one'], ['b-one']])
  } finally {
    await a.close()
    await b.close()
  }
})

it('keeps a one-shot run open for its held pi row, and reports the row when the deadline passes', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'])
  await fx.prepare(B, ['b-one'])
  const a = await fx.open(A)
  const b = await fx.open(B, START + 86_400_000)
  try {
    await tick(a)
    for (let n = 0; n < 3; n += 1) {
      await b.readInputs()
      expect(['armed', 'dispatching']).toContain((await b.nextDecision()).phase)
    }
    await b.readInputs()
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])

    clock = START + 86_400_000
    expect((await b.nextDecision()).phase).toBe('reporting')
  } finally {
    await a.close()
    await b.close()
  }
})

it('holds a row that falls back to pi, so it takes no seat while the server is busy', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'])
  await fx.prepare(B, ['b-one'], undefined, [{ kind: 'cursor', waitMinutes: 0 }])
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await tick(a)
    // The first runner's pool is at its usage limit.
    await b.log.append({
      at: b.now, kind: 'task.limited', task: taskId('earlier-row'), until: instant(START + 86_400_000), pool: 'cursor',
      pane: paneId('pane-earlier'), detail: 'usage limit', resets: instant(START + 86_400_000), origin: { kind: 'schedule' }, causedBy: null,
    })
    await b.readInputs()
    const decision = await b.nextDecision()
    // So `decide` proposes the second link, `pi`.
    expect(decision.commands).toMatchObject([{ kind: 'start-task', chainIndex: 1 }])
    await b.dispatch(decision)
    await b.readInputs()
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])

    await tick(b)
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])
    // It stays held, not lifted and held again each tick.
    expect((await b.log.events()).filter((event) => event.kind === 'task.unheld')).toEqual([])
    await fx.finish(A, 'a-one')
    await tick(a)
    await b.readInputs()
    await b.nextDecision()
    await b.readInputs()
    expect(held(b)).toEqual([])
    expect(await fx.opened()).toEqual(['a-one'])
  } finally {
    await a.close()
    await b.close()
  }
})

it('lets pi panes on two servers run together', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'])
  await fx.prepare(B, ['b-one'], '127.0.0.1:11500')
  const a = await fx.open(A)
  const b = await fx.open(B)
  try {
    await tick(a)
    await tick(b)
    expect([running(a), running(b)]).toEqual([['a-one'], ['b-one']])
  } finally {
    await a.close()
    await b.close()
  }
})

it('takes the lock again for a pi pane that outlived its daemon', async () => {
  const fx = await machine()
  await fx.prepare(A, ['a-one'])
  const first = await fx.open(A)
  await tick(first)
  await first.close()
  await fx.orphan('127.0.0.1-11434')

  const again = await fx.open(A)
  try {
    await tick(again)
    expect(running(again)).toEqual(['a-one'])
    expect(await fx.holder('127.0.0.1-11434')).toMatchObject({ pid: process.pid, instance: expect.stringContaining('run-a/a-one') })
  } finally {
    await again.close()
  }
})

it('keeps two instances apart when their runs share an id', async () => {
  const fx = await machine()
  const twin: Instance = { name: B.name, run: A.run }
  await fx.prepare(A, ['a-one'])
  await fx.prepare(twin, ['b-one'])
  const a = await fx.open(A)
  const b = await fx.open(twin)
  try {
    await tick(a)
    await tick(b)
    await tick(b)
    expect(held(b)).toEqual([{ task: 'b-one', why: MODEL_SERVER_HOLD }])
    expect((await b.log.events()).filter((event) => event.kind === 'task.unheld')).toEqual([])
    expect(await fx.opened()).toEqual(['a-one'])
  } finally {
    await a.close()
    await b.close()
  }
})

it('has a weekly run wait for a busy server and not stop', async () => {
  const s = await simulation()
  try {
    vi.stubEnv('XDG_STATE_HOME', join(s.root, 'state'))
    vi.stubEnv('OLLAMA_HOST', '')
    Object.assign(s.options.dependencies.daemon.taskAdapters, { pi: s.options.dependencies.daemon.taskAdapters.claude })
    const server = { kind: 'resource', resource: 'ollama-127.0.0.1-11434' } as const
    const other = machineLocks({ instance: 'other-run/other-row', root: modelServerLocksRoot(defaultLocksRoot(process.env, join(s.root, 'home'))) })
    const claim = await other.acquire(server, { wait: 0 })
    if (claim.kind !== 'held') throw new Error(`the server lock was ${claim.kind}`)
    // `pi` has no folder trust check, so the row runs in the instance folder, which needs none.
    await s.rows([{ ...row(s.root, 'local'), cwd: s.config.folder, agent: { kind: 'pi', model: 'qwen3', pool: 'claude' } }])

    await s.controller.tick()
    await s.controller.tick()
    expect(s.launched).toEqual([])
    expect(s.controller.state.runs[0]?.stopped).toBeNull()

    await claim.lock.release()
    await s.controller.tick()
    expect(s.launched).toEqual(['local'])
  } finally { await s.close() }
})
