/**
 * `lanes.<lane>.endsWith` — the Claude line ends the lane, on every pool.
 *
 * At noon a gateway row runs beside the Claude rows in one run. A spent `claude`
 * pool held only rows whose chain landed on it, so with Claude at its line and
 * a gateway row queued the run went to `feed-queue` and started the gateway row
 * rather than report. The lane's `endsWith` names the pool whose spent line
 * starts nothing anywhere; absent, the night keeps today's behavior.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, lastSignalOf, reduce } from '../src/event.js'
import type { PoolBudgetReading } from '../src/pool-budget.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  spentShare,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const NOW = instant(Date.UTC(2026, 8, 2, 16, 0))
const DEADLINE = instant(Date.UTC(2026, 8, 2, 22, 0))
const PANE = paneId('wG:p1')

const metered = { shape: 'window', ceilingPct: 95 } as const

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: DEADLINE,
  concurrency: 4,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: {
    default: {},
    byClass: {
      relay: { model: 'relay-5.3', pool: 'gateway' },
      probe: { model: 'claude-haiku-4-5-20251001', pool: 'claude' },
    },
  },
  pools: {
    claude: { concurrency: 3, budget: metered },
    gateway: { concurrency: 2, budget: { shape: 'seat' } },
  },
}

const reading: WindowReading = {
  kind: 'reading',
  percent: percent(20),
  resetFace: clockFace('5:00pm'),
  weekPercent: null,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
}

const win = (p: number): Extract<PoolBudgetReading, { shape: 'window' }> => ({ shape: 'window', percent: spentShare(p) })

const row = (id: string, cls: string): Task => ({
  id: taskId(id),
  budget: dollars(2),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
  class: cls,
})

/** The five-hour window has room throughout, so only the pool's own line is in play. */
const run = (over: Partial<RunState>, endsWith?: string, claudeSpent = 96): RunState => ({
  ...EMPTY_RUN_STATE({ ...SEED, ...(endsWith === undefined ? {} : { endsWith }) }),
  phase: 'dispatching',
  readings: [reading],
  poolReadings: { claude: win(claudeSpent) },
  startedAt: instant(NOW - mins(30)),
  ...over,
})

const decided = (state: RunState) => {
  const out = decide(state, NOW)
  return {
    starts: out.commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : [])),
    refusals: out.events.flatMap((e) => (e.kind === 'run.no_room' ? [e.why] : [])),
    phase: out.phase,
  }
}

const running = (r: Task): RunState['running'][number] => ({
  task: r,
  pane: paneId('w14T:p1'),
  since: instant(NOW - mins(5)),
  chainIndex: 0,
  pool: r.class === 'relay' ? 'gateway' : 'claude',
})

describe('the Claude line is reached with a gateway row queued', () => {
  const queued = [row('relay-row', 'relay')]

  it('starts nothing on any pool when the lane ends with claude', () => {
    const out = decided(run({ queue: queued }, 'claude'))
    expect(out.starts).toEqual([])
    expect(out.refusals).toEqual(['lane-ended'])
  })

  it('starts the gateway row when the lane names no ending pool', () => {
    expect(decided(run({ queue: queued })).starts).toEqual(['relay-row'])
  })

  it('starts the gateway row while Claude is under its line', () => {
    expect(decided(run({ queue: queued }, 'claude', 20)).starts).toEqual(['relay-row'])
  })

  it('reports from settling instead of going back to the queue', () => {
    expect(decided(run({ phase: 'settling', queue: queued }, 'claude')).phase).toBe('reporting')
    expect(decided(run({ phase: 'settling', queue: queued })).phase).toBe('feed-queue')
  })
})

describe('rows already running when the line is reached', () => {
  const live = row('relay-live', 'relay')
  const queue = [live, row('probe-row', 'probe')]
  const state = (rows: RunState['running']): RunState =>
    run({ phase: 'settling', queue, started: [live.id], running: rows }, 'claude')

  it('are left alone, and the run does not report over them', () => {
    const out = decide(state([running(live)]), NOW)
    expect(out.phase).not.toBe('reporting')
    expect(out.commands.map((c) => c.kind)).not.toContain('abandon')
    expect(out.commands.map((c) => c.kind)).not.toContain('start-task')
  })

  it('report once they finish, with a row still queued', () => {
    expect(decided(state([])).phase).toBe('reporting')
  })
})

/**
 * `2026-10-02-noon`: fourteen rows finished, seven waited on a spent `claude`
 * pool, and the run refused them `lane-ended` on every tick from 1:29 PM to
 * 12:10 AM without leaving `dispatching`. Nothing was running, so nothing could
 * ever resolve them, and only a stop by hand ended it.
 */
describe('a noon run left holding rows the spent line will never start', () => {
  const left = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => row(`left-${id}`, 'probe'))

  /** Each tick's phase becomes the next tick's, as the daemon's fold makes it. */
  const walk = (from: RunState, ticks: number): readonly string[] => {
    const phases: string[] = []
    let state = from
    for (let i = 0; i < ticks; i += 1) {
      const out = decide(state, NOW)
      phases.push(out.phase)
      if (out.phase === 'reporting') break
      state = { ...state, phase: out.phase }
    }
    return phases
  }

  it('leaves dispatching for settling, and reports, starting nothing on the way', () => {
    const state = run({ queue: left }, 'claude')
    expect(decided(state).starts).toEqual([])
    expect(walk(state, 5)).toEqual(['settling', 'reporting'])
  })

  it('waits out a row still running, then reports', () => {
    const live = row('probe-live', 'probe')
    const busy = run(
      { queue: [live, ...left], started: [live.id], running: [running(live)] },
      'claude',
    )
    expect(walk(busy, 5)).toEqual(['settling', 'settling', 'settling', 'settling', 'settling'])
    expect(walk({ ...busy, phase: 'settling', running: [] }, 5)).toEqual(['reporting'])
  })

  it('keeps dispatching while the line has room, which is what the rows wait for', () => {
    expect(decided(run({ queue: left }, 'claude', 20)).phase).toBe('dispatching')
  })

  it('does not ask a refilling lane for work it may not start', () => {
    const refilling = run({ phase: 'reporting', queue: left, refill: true }, 'claude')
    const out = decide(refilling, NOW)
    expect(out.phase).toBe('reporting')
    expect(out.commands.map((c) => c.kind)).toContain('publish')
  })
})

it('replays output before a later paint even across the budget reading expiry', () => {
  const task = taskId('sample-row')
  const at = instant(NOW + 1)
  const initial = run({
    poolReadings: { claude: { ...win(96), readAt: instant(NOW - mins(15)) } },
  }, 'claude')
  const progress = {
    id: eventId('1'), kind: 'progress.seen', task,
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  } as const
  const signal = { kind: 'pane-painted', at } as const
  const legacy = reduce(reduce(initial, {
    ...progress, at: NOW, signal: { kind: 'new-output', evidence: 'New sample output' },
  }), { id: eventId('2'), kind: 'signal.seen', task, at, signal })
  const compact = reduce(initial, {
    ...progress, at, outputAt: NOW, signal: { kind: 'new-output', digest: 'sample-digest', excerpt: 'New sample output' },
  })
  expect(compact.endingBudgetReached).toBe(legacy.endingBudgetReached)
  expect(compact.endingBudgetReached).toBe(true)
  expect(lastSignalOf(compact, task)).toEqual(lastSignalOf(legacy, task))
  expect(lastSignalOf(compact, task)).toEqual(signal)
})
