/**
 * **FM-US-01: usage sits unspent overnight — the queue empties, a refill
 * never lands, or a pool sits idle while usage is left.**
 *
 * 30 September: 8 slots, and Codex ran nothing until 7 AM. The rules:
 * `queue-empty` asks for work, per pool, and a question the desk
 * pane does not take goes to a helper.
 */

import { describe, expect, it } from 'vitest'

import { decide, underfilledPools } from '../../packages/deciding/src/decide.js'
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
import { deliverToFor } from '../../packages/deciding/src/prompt.js'
import type { Task } from '../../packages/deciding/src/queue.js'

const NOW = instant(Date.UTC(2026, 8, 30, 5, 0))

const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('wN:p1'),
    paneState: 'working' as const,
  },
]

const window = { shape: 'window' as const, ceilingPct: percent(95) }

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(420)),
  concurrency: 8,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: {
    claude: { concurrency: 2, budget: window },
    codex: { concurrency: 3, budget: window },
  },
}

const row = (id: string, pool: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  agent: { model: pool === 'codex' ? 'gpt-5.6-luna' : 'claude-opus-5', pool },
})

const working = (id: string, pool: string) => ({
  task: row(id, pool),
  pane: paneId(`${id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

/** Claude is full at 2 of 2; Codex runs nothing. */
const CLAUDE_FULL = [working('c1', 'claude'), working('c2', 'claude')]

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue: CLAUDE_FULL.map((r) => r.task),
  started: CLAUDE_FULL.map((r) => r.task.id),
  running: CLAUDE_FULL,
  ...over,
})

const asks = (s: RunState): boolean =>
  decide(s, NOW).commands.some((c) => c.kind === 'wake' && c.prompt === 'queue-empty')

describe('FM-US-01: room left and nothing to run asks for work', () => {
  it('asks when the queue has emptied and nothing runs', () => {
    expect(asks(state({ queue: [], started: [], running: [] }))).toBe(true)
  })

  /** A Claude row held on a file the world has not made: queued, but no help to Codex. */
  const held: Task = {
    ...row('held-on-an-asset', 'claude'),
    preconditions: [{ kind: 'file-exists', glob: 'assets/not-yet.png' }],
  }
  const codexIdle = state({ queue: [...CLAUDE_FULL.map((r) => r.task), held] })

  it('names the idle pool while another pool is full', () => {
    expect(underfilledPools(codexIdle, NOW)).toEqual([{ pool: 'codex', free: 3, concurrency: 3 }])
  })

  it('asks for the idle pool from dispatching with a row still queued', () => {
    const out = decide(codexIdle, NOW)
    expect(out.phase).toBe('dispatching')
    expect(asks(codexIdle)).toBe(true)
  })

  it('asks again on the next tick when the question did not land', () => {
    expect(asks(state({ asked: { 'queue-empty': { asks: 1, landed: 0, since: NOW } } }))).toBe(true)
  })

  it('sends the question to a helper once the desk pane has refused it twice', () => {
    expect(deliverToFor('queue-empty', { asks: 2, landed: 0 })).toBe('helper')
    expect(deliverToFor('queue-empty', { asks: 1, landed: 0 })).toBe('waits-for-the-pane')
  })

  it('(control) does not ask while every pool is working and a row waits for a slot', () => {
    const busy = [...CLAUDE_FULL, ...['x1', 'x2', 'x3'].map((id) => working(id, 'codex'))]
    const full = state({
      running: busy,
      queue: [...busy.map((r) => r.task), row('next', 'claude')],
      started: busy.map((r) => r.task.id),
    })
    expect(underfilledPools(full, NOW)).toEqual([])
    expect(asks(full)).toBe(false)
  })

  /**
   * Waits on a ruling. With Claude full and a Claude row waiting, the core does not ask for
   * Codex work: `someRowIsMerelyWaiting` holds the ask, by the 23 September fix ("'there is
   * nothing to run' is firing needlessly"). Asking here reverses that fix.
   */
  it.todo(
    'asks before any slot idles more than one tick while other rows wait on a full pool',
  )
})
