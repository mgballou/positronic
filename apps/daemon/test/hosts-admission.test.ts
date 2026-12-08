import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { status } from '../../cli/src/status.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { localHost, sshHost } from '../../../packages/hosts/test/fixtures.js'
import { finish, loopback } from '../../../packages/hosts/test/loopback.js'
import type { Loopback } from '../../../packages/hosts/test/loopback.js'
import { hostStore } from '../../../packages/hosts/src/index.js'
import { deviceGate } from '../../../packages/deciding/src/device-gates.js'
import { memoryElsewhere } from '../src/device-health.js'
import { rowLockResource } from '../src/row-locks.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'

/**
 * The real daemon entry point (`bin.ts`, its tick loop and its own clock) over a
 * queue file, with the loopback second host. Nothing reaches a real SSH server
 * or herdr.
 */
const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const TSX = import.meta.resolve('tsx')

type LogEvent = { readonly kind: string; readonly task?: string; readonly pane?: string; readonly why?: unknown; readonly status?: string; readonly fault?: unknown }

let world: Loopback
const children: ReturnType<typeof spawn>[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    // Asked first, so the daemon's last command finishes before the folder is removed.
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 20_000)
    await gone
    clearTimeout(force)
  }
  await world.cleanup()
})

async function daemon(row: Record<string, unknown> = {}) {
  world = await loopback()
  await writeFile(join(world.env['LOOPBACK_BIN']!, 'gh'), '#!/bin/sh\necho "[]"\n')
  await chmod(join(world.env['LOOPBACK_BIN']!, 'gh'), 0o755)
  const folder = join(world.root, 'instance')
  const state = join(world.root, 'xdg-state')
  await mkdir(join(folder, 'queue', 'night'), { recursive: true })
  const answers = ['sample', folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, world.home)
  // The local host is read with the same fixture commands, so nothing here depends on this machine's memory.
  await writeConfig({ ...config, hosts: [localHost({ os: 'macos' }), sshHost()] } as typeof config)
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify([{
    name: 'row-one', brief: 'Add a line to README.md.', cwd: world.checkout, lock: null, budget_minutes: 60, cost_budget: 1,
    agent: { kind: 'claude' }, host: 'second', ...row,
  }]))
  const env = { ...world.env, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(world.home, '.config'), XDG_RUNTIME_DIR: join(world.root, 'run') }
  const log = join(state, 'positronic', 'sample', 'runs', 'hosts-e2e', 'log.jsonl')
  let output = ''
  const boot = () => {
    const child = spawn(process.execPath, ['--import', TSX, BIN, '--config', folder, '--lane', 'night', '--run', 'hosts-e2e'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', (chunk) => { output += String(chunk) })
    child.stderr.on('data', (chunk) => { output += String(chunk) })
    children.push(child)
  }
  const events = async (): Promise<LogEvent[]> => existsSync(log)
    ? (await readFile(log, 'utf8')).split('\n').filter((line) => line.endsWith('}')).map((line) => JSON.parse(line) as LogEvent)
    : []
  const until = async (kind: string): Promise<LogEvent> => {
    const deadline = Date.now() + 60_000
    for (;;) {
      const found = (await events()).find((event) => event.kind === kind)
      if (found !== undefined) return found
      if (Date.now() > deadline) throw new Error(`no ${kind}; log: ${JSON.stringify((await events()).map((event) => [event.kind, event.why, event.fault]))}\n${output}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  const prompted = async () => {
    const deadline = Date.now() + 30_000
    while ((await world.herdr()).prompts.length === 0) {
      if (Date.now() > deadline) throw new Error('the remote agent was never briefed')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  return { folder, env, boot, events, until, prompted }
}

describe('the daemon with a second host', () => {
  it('starts a pinned row there, reads its sentinel home and ends the row', async () => {
    const run = await daemon()
    run.boot()
    expect((await run.until('task.started')).pane).toMatch(/^ssh:second:agent-server:p\d+$/)
    await run.prompted()
    // The daemon's own prompt, as sent: no folder of this machine's in it.
    const brief = (await world.herdr()).prompts[0]!.text
    expect(brief).toContain('Add a line to README.md.')
    for (const mine of [world.home, run.folder, run.env.XDG_STATE_HOME, world.checkout]) expect(brief).not.toContain(mine)
    const shown = await status(['--folder', run.folder], undefined, run.env, world.home)
    expect(shown.stdout).toContain('host second (ssh, macos): 8192 MiB free')
    expect(shown.stdout).toContain('agent row-one on second')

    const { checkout } = await finish(world, 'row-one')
    await run.until('sentinel.seen')
    await run.until('agent.retired')
    const kinds = (await run.events()).map((event) => event.kind)
    expect(kinds).not.toContain('task.abandoned')
    expect(kinds).not.toContain('fault.raised')
    expect((await world.herdr()).panes).toEqual({})
    expect(existsSync(join(checkout, 'done.txt'))).toBe(true)
    expect(existsSync(join(world.checkout, 'done.txt'))).toBe(true)
  }, 120_000)

  it('refuses a malformed remote sentinel the way it refuses a local one', async () => {
    const run = await daemon()
    run.boot()
    await run.until('task.started')
    await run.prompted()
    await finish(world, 'row-one', 'not json')
    const refused = await run.until('fault.raised')
    expect(refused.fault).toMatchObject({ kind: 'sentinel-unreadable', task: 'row-one' })
    expect((await run.events()).map((event) => event.kind)).not.toContain('sentinel.seen')
  }, 120_000)

  it('holds a pinned row that does not fit, without a pane, and starts it once it does', async () => {
    const run = await daemon()
    await world.set('level', '4\n')
    run.boot()
    expect((await run.until('task.held')).why).toBe('host-wait: pinned to second: memory pressure is critical')
    expect((await world.herdr()).panes).toEqual({})
    const shown = await status(['--folder', run.folder], undefined, run.env, world.home)
    expect(shown.stdout).toContain('refused: memory pressure is critical')
    expect((await run.events()).map((event) => event.kind)).not.toContain('task.starting')
    await world.set('level', '1\n')
    await run.until('task.started')
  }, 120_000)

  it('places nothing for a row whose lock another run holds', async () => {
    const run = await daemon({ lock: 'shared' })
    const other = machineLocks({ instance: 'other-run/other-row', root: defaultLocksRoot(run.env, world.home) })
    const taken = await other.acquire({ kind: 'resource', resource: rowLockResource('shared') })
    expect(taken.kind).toBe('held')
    run.boot()
    await run.until('lock.elsewhere')
    expect(await hostStore(join(run.env.XDG_STATE_HOME, 'positronic', 'sample')).read('row-one')).toBeNull()
    if (taken.kind === 'held') await taken.lock.release()
    await run.until('task.started')
  }, 120_000)

  it('neither abandons nor faults while the host does not answer', async () => {
    const run = await daemon()
    run.boot()
    await run.until('task.started')
    await run.prompted()
    await world.down(true)
    await new Promise((resolve) => setTimeout(resolve, 4_000))
    // The daemon did ask and got no answer: without that, the checks below would prove nothing.
    const record = await hostStore(join(run.env.XDG_STATE_HOME, 'positronic', 'sample')).read('row-one')
    expect(record).toMatchObject({ ended: false, unreachableSince: expect.any(Number) })
    const kinds = (await run.events()).map((event) => event.kind)
    expect(kinds).not.toContain('task.abandoned')
    expect(kinds).not.toContain('fault.raised')
    await world.down(false)
  }, 120_000)
})

describe('this machine\'s memory gate', () => {
  const policy = {
    gpuWaitMs: 1, memoryFreeGB: 4, windowsMemoryFreeGB: 2, memoryIdleWaitMs: 60_000, diskFreeGB: 1,
    loadHigh: 100, loadHighMs: 60_000, swapPagesPerSecond: 10, pressureRecheckMs: 1_000, readingWaitMs: 60_000,
  }
  const low = { memoryFreeGB: 0.5, windowsMemoryFreeGB: null, swapPagesPerSecond: 500, load: 1, diskFreeGB: 50, gpuBusy: false }
  const gate = (reading: typeof low | ReturnType<typeof memoryElsewhere>) => deviceGate({
    now: 0, end: 1_000_000, row: 'row-one', gpu: false, running: 0, runningGpu: false, reading, policy, timers: { gpu: {} },
  }).verdict.kind

  it('is skipped for a row placed on another host, which still waits for disk here', () => {
    expect(gate(low)).toBe('wait')
    expect(gate(memoryElsewhere(low))).toBe('start')
    expect(gate(memoryElsewhere({ ...low, diskFreeGB: 0 }))).toBe('offload')
    expect(memoryElsewhere(null)).toBeNull()
  })
})
