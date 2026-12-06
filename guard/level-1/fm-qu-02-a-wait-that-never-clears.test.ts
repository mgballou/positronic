/**
 * **FM-QU-02: a row waits on a row, a marker or a cycle that can never clear.**
 *
 * 27 September: about an hour at 0 of 5 slots while rows waited on each other.
 * The rule: an `after` that can never be met is not a wait, so a run
 * holding only such rows asks the desk for work rather than sit in
 * `dispatching` saying nothing.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { decide } from '../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../packages/deciding/src/event.js'
import type { RunSeed, RunState } from '../../packages/deciding/src/event.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../../packages/deciding/src/primitives.js'
import type { Task } from '../../packages/deciding/src/queue.js'

const NOW = instant(Date.UTC(2026, 8, 27, 3, 0))

const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(24),
    resetFace: clockFace('11:20pm'),
    readAt: NOW,
    source: paneId('wC:p1'),
    paneState: 'working' as const,
  },
]

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(600)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: {
    claude: { concurrency: 5, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  },
}

/** Noon: no refill and no deadline, so only the 24-hour backstop ends it. */
const NOON: RunSeed = { ...SEED, refill: false, deadline: null }

const row = (id: string, preconditions?: Task['preconditions']): Task => ({
  id: taskId(id),
  budget: dollars(9.5),
  minutes: mins(120),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  agent: { model: 'claude-opus-5', effort: 'medium' as const, pool: 'claude' },
  ...(preconditions === undefined ? {} : { preconditions }),
})

const after = (...ids: string[]): Task['preconditions'] => [
  { kind: 'after', tasks: ids.map(taskId) },
]

const marker = (writer: string): Task['preconditions'] => [
  { kind: 'file-exists', glob: `var/liveness/${writer}.json` },
]

const state = (queue: readonly Task[], seed: RunSeed = SEED): RunState => ({
  ...EMPTY_RUN_STATE(seed),
  phase: 'dispatching',
  readings: ROOM,
  queue,
})

const tick = (s: RunState) => {
  const out = decide(s, NOW)
  return {
    phase: out.phase,
    asks: out.commands.some((c) => c.kind === 'wake' && c.prompt === 'queue-empty'),
    starts: out.commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : [])),
  }
}

describe('FM-QU-02: a wait that can never clear asks for work', () => {
  it('asks about two rows that wait on each other', () => {
    const out = tick(state([row('a', after('b')), row('b', after('a'))]))
    expect(out.starts).toEqual([])
    expect(out.asks).toBe(true)
  })

  it('asks about a row that waits on itself', () => {
    expect(tick(state([row('a', after('a'))])).asks).toBe(true)
  })

  it('asks about a row whose `after` names a row nobody queued', () => {
    expect(tick(state([row('a', after('never-queued'))])).asks).toBe(true)
  })

  it('asks about a row gated on a marker no row in the run writes', () => {
    expect(tick(state([row('a', marker('nobody-writes-this'))])).asks).toBe(true)
  })

  it('asks on a lane with no refill when every row waits on a dead `after`', () => {
    const out = tick(state([row('a', after('b')), row('b', after('a'))], NOON))
    expect(out.phase).toBe('dispatching')
    expect(out.asks).toBe(true)
  })

  it('(control) starts the prerequisite of a wait that will clear, and does not ask', () => {
    const out = tick(state([row('a', after('b')), row('b')]))
    expect(out.starts).toEqual(['b'])
    expect(out.asks).toBe(false)
  })

  it('asks on a lane with no refill about a marker nothing writes', () => {
    const out = tick(state([row('a', marker('nobody-writes-this'))], NOON))
    expect(out.phase).toBe('dispatching')
    expect(out.starts).toEqual([])
    expect(out.asks).toBe(true)
  })

  it('(control) a lane with no refill stays quiet while the task that writes the marker is still coming', () => {
    const out = tick(state([row('a', marker('b')), row('b')], NOON))
    expect(out.starts).toEqual(['b'])
    expect(out.asks).toBe(false)
  })

  it('(control) a lane with no refill stays quiet on a glob the world may write, outside `var/liveness`', () => {
    const waitsOnTheWorld: Task['preconditions'] = [{ kind: 'file-exists', glob: 'assets/ready.flag' }]
    expect(tick(state([row('a', waitsOnTheWorld)], NOON)).asks).toBe(false)
  })
})

describe('FM-QU-02: the queue check refuses a wait that can never clear when the queue is written', () => {
  let folder = ''
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'positronic-fm-qu-02-'))
  })
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  const bin = fileURLToPath(new URL('../../apps/cli/src/bin.ts', import.meta.url))
  const tsx = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url))
  const queued = (id: string, preconditions?: readonly unknown[]) => ({
    id, budget: 1, minutes: 15, lock: null, lane: 'night', brief: `briefs/${id}.md`, cwd: folder,
    ...(preconditions === undefined ? {} : { preconditions }),
  })
  const check = async (rows: readonly unknown[]) => {
    const path = join(folder, 'queue.json')
    await writeFile(path, JSON.stringify({ rows }))
    return spawnSync(tsx, [bin, 'queue', 'check', path], { encoding: 'utf8', timeout: 60_000 })
  }
  const waitsOn = (...tasks: string[]) => [{ kind: 'after', tasks }]
  const marker = (writer: string) => [{ kind: 'file-exists', glob: `var/liveness/${writer}.json` }]

  it('refuses two rows that wait on each other', async () => {
    const out = await check([queued('a', waitsOn('b')), queued('b', waitsOn('a'))])
    expect(out.status).toBe(1)
    expect(out.stdout).toContain('queue.rowRefused a: waits in a cycle')
    expect(out.stdout).toContain('queue.rowRefused b: waits in a cycle')
  })

  it('refuses a row that waits on itself, and a longer ring', async () => {
    expect((await check([queued('a', waitsOn('a'))])).stdout).toContain('queue.rowRefused a: waits in a cycle')
    const ring = await check([queued('a', waitsOn('c')), queued('b', waitsOn('a')), queued('c', waitsOn('b'))])
    expect(ring.status).toBe(1)
    expect(ring.stdout.match(/waits in a cycle/g)).toHaveLength(3)
  })

  it('refuses a row gated on a marker no row in the queue writes', async () => {
    const out = await check([queued('a', marker('nobody-writes-this'))])
    expect(out.status).toBe(1)
    expect(out.stdout).toContain('queue.rowRefused a: waits on var/liveness/nobody-writes-this.json, which no row writes')
  })

  it('(control) accepts a wait that clears: a chain, and a marker a queued row writes', async () => {
    const out = await check([queued('a', waitsOn('b')), queued('b', marker('c')), queued('c')])
    expect(out.stdout).toBe('Queue is valid.\n')
    expect(out.status).toBe(0)
  })

  it('(control) leaves a glob outside `var/liveness`, which the world may write', async () => {
    const out = await check([queued('a', [{ kind: 'file-exists', glob: 'drops/ready.flag' }])])
    expect(out.status).toBe(0)
  })
})
