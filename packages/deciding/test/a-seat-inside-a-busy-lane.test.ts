/**
 * **A lane can be busy and a seat inside it idle, and nothing saw it.**
 *
 * His words, 22 September 00:34: *"'i only wrote two rows' means nothing when
 * you write rows throughout the night continuously while refill is on. the
 * concept of refill needs to be expanded? refill needs to exist per inference
 * lane, perhaps? there are some interactions i hadnt forseen between multiple
 * inference types."*
 *
 * Run `2026-09-22-midnight` is the measurement. The lane carried two rows on
 * a one-seat pool; both finished, the second retiring at 00:22:59. Nothing started on
 * that seat until 00:38:09, when four rows arrived from the queue file by an
 * edit refill had no part in — fifteen minutes and ten seconds of a seat with
 * `concurrency: 1` and a `seat` budget that can never be over.
 *
 * Refill never asked, and its log says why: `queue-empty` was sent **zero**
 * times all night, because the lane still held eight pending rows and
 * `startable(state).length === 0` was false on every one of the 112 ticks.
 * Every one of those rows was bound for `claude`. The run sat in `Dispatching`
 * from 00:18:01 to 00:49:02 and that arm never asked for work at all.
 *
 * The shape below is that lane at 00:23: `claude` full at 2 of 2, `codex-luna`
 * holding one of three, `gateway` free, and a queue of rows every one of which
 * names `claude` first and `codex-luna` second. The old reading answers *the
 * queue is not empty*, which is true and is not the question.
 */

import { describe, expect, it } from 'vitest'

import { decide, underfilledPools } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState } from '../src/event.js'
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
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const NOW = instant(1_790_051_000_000)

/** A readable five-hour window with room, so nothing here turns on money. */
const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('wZP:p1'),
    paneState: 'working' as const,
  },
]

/** `assistant.config.json` as the night ran it, minus the pools it never uses. */
const POOLS = {
  claude: { concurrency: 2, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  codex: { concurrency: 3, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  'codex-luna': {
    concurrency: 3,
    parent: 'codex',
    budget: { shape: 'window' as const, ceilingPct: percent(95) },
  },
  gateway: { concurrency: 1, budget: { shape: 'seat' as const } },
}

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(420)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: {
    default: {},
    byClass: {
      code: [
        { model: 'claude-opus-5', pool: 'claude', waitMinutes: 8 },
        { kind: 'codex' as const, model: 'gpt-5.6-luna', pool: 'codex-luna' },
      ],
    },
  },
  pools: POOLS,
}

const row = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  class: 'code',
  ...over,
})

/** The eight that were waiting, every one of them a Claude row. */
const PENDING = [
  'local-batch-crossover',
  'local-context-vs-streams',
  'local-lane-decides-next',
  'local-kv-quant-measured',
  'local-agents-finish-faster',
  'bonsai-vs-glimmer-gated',
  'qwen36-first-contact',
  'brick-arena-human-vs-jev',
].map((id) => row(id))

const working = (id: string, pool: string) => ({
  task: row(id),
  pane: paneId(`${id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

/** Two on Claude and one on Luna, which is what was running at 00:23. */
const RUNNING = [
  working('local-concurrency-measured', 'claude'),
  working('dm-backstage-next-milestone', 'claude'),
  working('brick-arena-live-split-screen', 'codex-luna'),
]

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue: [...PENDING, ...RUNNING.map((r) => r.task)],
  started: RUNNING.map((r) => r.task.id),
  running: RUNNING,
  ...over,
})

const asks = (out: ReturnType<typeof decide>): boolean =>
  out.commands.some((c) => c.kind === 'wake' && c.prompt === 'queue-empty')

describe('the seat that sat free for fifteen minutes', () => {
  it('names the idle pool and no other', () => {
    expect(underfilledPools(state(), NOW).map((u) => u.pool)).toEqual(['gateway'])
  })

  it('counts the free slot rather than only naming the pool', () => {
    expect(underfilledPools(state(), NOW)).toEqual([{ pool: 'gateway', free: 1, concurrency: 1 }])
  })

  it('leaves a full pool alone, however long its rows have waited', () => {
    // `claude` is at 2 of 2. A pool at its cap is not under-filled, and the
    // eight rows waiting on it are the opposite of a reason to write more.
    expect(underfilledPools(state(), NOW).map((u) => u.pool)).not.toContain('claude')
  })

  it('leaves a pool alone that a pending row could still fall to', () => {
    // `codex-luna` holds one of three and is the second link in every pending
    // row's chain. It is spoken for, and a row written for it would be a
    // duplicate of work the queue already holds.
    expect(underfilledPools(state(), NOW).map((u) => u.pool)).not.toContain('codex-luna')
  })

  it('names a pool that pinned rows may not fall to', () => {
    // Two changes landed apart: one read the whole chain here, the other
    // taught a row to cut it. A row pinned to `claude` will wait rather than
    // start on `codex-luna`, so eight of them leave that pool, and its parent,
    // as idle as if they were not queued at all.
    const pinned = state({
      queue: [
        ...PENDING.map((t) => ({ ...t, pools: ['claude'] })),
        ...RUNNING.map((r) => r.task),
      ],
    })
    expect(underfilledPools(pinned, NOW).map((u) => u.pool)).toEqual([
      'codex',
      'codex-luna',
      'gateway',
    ])
  })

  /**
   * **This asked, until 23 September, and now it holds.** `claude` is full at
   * 2 of 2 and all eight pending rows are waiting on it, so every one of them
   * will start by itself as slots free — and a row that starts by itself is not
   * a question for the desk, whatever an unrelated pool is doing. See
   * `queue-empty-holds-for-a-waiting-row.test.ts` for the night that changed
   * it and for his words.
   *
   * The under-fill readings above are untouched: `gateway` really is standing, and
   * `poolsIdleLine` still names it the moment something else makes the run ask.
   * What changed is that a standing pool is no longer on its own a reason to
   * ask.
   */
  it('holds the question while every pending row is waiting on a full pool', () => {
    expect(asks(decide(state(), NOW))).toBe(false)
    expect(asks(decide(state({ phase: 'feed-queue' }), NOW))).toBe(false)
  })

  it('asks from Dispatching once no pending row is merely waiting', () => {
    // The 22 September defect was that `Dispatching` had no way to ask for work
    // at all — it sat in that phase for thirty-one minutes and asked nothing.
    // Drop the rows that were waiting on `claude` and the arm still asks, which
    // is the half of M7-08 that stands.
    const standing = state({ queue: RUNNING.map((r) => r.task) })
    expect(asks(decide(standing, NOW))).toBe(true)
  })

  it('asks without leaving the phase, so nothing it was doing is delayed', () => {
    expect(decide(state({ queue: RUNNING.map((r) => r.task) }), NOW).phase).toBe('dispatching')
  })
})

describe('what an under-fill is not', () => {
  it('says nothing when every pool is working or spoken for', () => {
    const busy = state({
      running: [...RUNNING, working('playlist-me-gamut-and-ink', 'gateway')],
      started: [...RUNNING.map((r) => r.task.id), taskId('playlist-me-gamut-and-ink')],
    })
    expect(underfilledPools(busy, NOW)).toEqual([])
    expect(asks(decide(busy, NOW))).toBe(false)
  })

  it('does not ask on a lane that does not refill', () => {
    expect(asks(decide(state({ refill: false }), NOW))).toBe(false)
    expect(asks(decide(state({ phase: 'feed-queue', refill: false }), NOW))).toBe(false)
  })

  it('answers nothing for a config that names no pools', () => {
    // The whole per-pool reading is off for a deployment that never declared
    // its lanes, and the lane-wide question it had before is untouched.
    const unpooled = state({ pools: undefined })
    expect(underfilledPools(unpooled, NOW)).toEqual([])
    expect(asks(decide(unpooled, NOW))).toBe(false)
  })

  it('stops asking once the question has been put three times', () => {
    // `askAgain` bounds this question wherever it is put, so a pool that
    // stays idle all night does not put it 112 times.
    const spent = state({
      asked: { 'queue-empty': { asks: 3, landed: 0, since: NOW } },
    })
    expect(asks(decide(spent, NOW))).toBe(false)
  })
})

describe('the lane-wide reading it replaces', () => {
  it('still asks when the queue holds nothing startable at all', () => {
    const drained = state({ phase: 'feed-queue', queue: RUNNING.map((r) => r.task) })
    expect(asks(decide(drained, NOW))).toBe(true)
  })
})
