/**
 * **A pool the config benches is out of play: never offered, never free,
 * never a place to fall.**
 *
 * His rule, 27 September 2026: *"No codex no zai, rows should also not have a
 * prefix of their inference."* The agent repo's config still declares the
 * `codex`, `codex-luna`, `codex-heavy`, `codex-astra` and `zai` pools, and a
 * pool's `concurrency` must be a positive integer, so there was no way in the
 * config to say *not now*.
 *
 * Run `2026-09-27-noon` is the measurement. At 3:48 PM the daemon raised
 * `queue-empty` twice in 35 seconds, and each one said *"These inference pools
 * can take a row now and have none: codex (3 of 3 free), codex-luna (3 of 3
 * free), codex-heavy (1 of 1 free), codex-astra (1 of 1 free), zai (1 of 1
 * free). Write work that names them."* Every pool it named was one he had
 * ruled out, and each ask costs the desk a whole-context turn.
 *
 * The shape below is that lane: `claude` full, the Codex family and `zai`
 * benched with every slot free.
 */

import { describe, expect, it } from 'vitest'

import { PoolsConfig } from '../src/config.js'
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

const WINDOW = { shape: 'window' as const, ceilingPct: percent(95) }

/** The agent repo's pools on 27 September, with the ruled-out ones benched. */
const POOLS = {
  claude: { concurrency: 2, budget: WINDOW },
  codex: { concurrency: 3, budget: WINDOW, benched: true },
  'codex-luna': { concurrency: 3, parent: 'codex', budget: WINDOW, benched: true },
  'codex-heavy': { concurrency: 1, parent: 'codex', budget: WINDOW, benched: true },
  'codex-astra': { concurrency: 1, parent: 'codex', budget: WINDOW, benched: true },
  zai: { concurrency: 1, budget: { shape: 'seat' as const }, benched: true },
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

const working = (id: string, pool: string) => ({
  task: row(id),
  pane: paneId(`${id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

/** `claude` at 2 of 2, and nothing anywhere else. */
const FIRST = working('first-claude-row', 'claude')
const RUNNING = [FIRST, working('second-claude-row', 'claude')]

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue: RUNNING.map((r) => r.task),
  started: RUNNING.map((r) => r.task.id),
  running: RUNNING,
  ...over,
})

const starts = (out: ReturnType<typeof decide>) =>
  out.commands.flatMap((c) => (c.kind === 'start-task' ? [c] : []))

describe('the config says a pool is benched', () => {
  it('parses, and is optional', () => {
    const parsed = PoolsConfig.parse({
      claude: { concurrency: 2 },
      zai: { concurrency: 1, benched: true },
    })
    expect(parsed['zai']?.benched).toBe(true)
    expect(parsed['claude']?.benched).toBeUndefined()
  })
})

describe('queue-empty on 27 September', () => {
  it('offers no benched pool, however many slots it has free', () => {
    expect(underfilledPools(state(), NOW)).toEqual([])
  })

  it('still offers a pool that is not benched', () => {
    const unbenched = state({
      pools: { ...POOLS, zai: { concurrency: 1, budget: { shape: 'seat' as const } } },
    })
    expect(underfilledPools(unbenched, NOW)).toEqual([{ pool: 'zai', free: 1, concurrency: 1 }])
  })

  it('benches every child of a benched parent', () => {
    // `codex` is the shared ceiling the three Codex leaves draw from. Benching
    // it and forgetting one leaf would leave that leaf on offer with slots no
    // row can reach.
    const parentOnly = state({
      pools: {
        claude: POOLS.claude,
        codex: POOLS.codex,
        'codex-luna': { concurrency: 3, parent: 'codex', budget: WINDOW },
      },
    })
    expect(underfilledPools(parentOnly, NOW)).toEqual([])
  })
})

describe('a runner chain with a benched link', () => {
  it('does not fall to the benched link once its wait runs out', () => {
    // Nine minutes on a full `claude` is past the first link's eight, so the
    // row used to fall to `codex-luna`. Benched, that link is not there: the
    // `claude` link is the last one, and the last link waits.
    const waiting = state({
      queue: [...RUNNING.map((r) => r.task), row('a-code-row')],
      runnerWaits: [
        {
          task: taskId('a-code-row'),
          pool: 'claude',
          chainIndex: 0,
          since: instant(NOW - mins(9)),
          accountedSeconds: 0,
        },
      ],
    })
    expect(starts(decide(waiting, NOW))).toEqual([])
  })

  it('starts on the unbenched link when it has room', () => {
    const roomy = state({
      queue: [FIRST.task, row('a-code-row')],
      started: [FIRST.task.id],
      running: [FIRST],
    })
    expect(starts(decide(roomy, NOW)).map((c) => [String(c.task), c.chainIndex])).toEqual([
      ['a-code-row', 0],
    ])
  })
})

describe('a row that names a benched pool', () => {
  it('is refused as pool-benched, and never starts', () => {
    const named = state({
      queue: [
        ...RUNNING.map((r) => r.task),
        row('names-zai', { agent: { kind: 'claude', pool: 'zai' } }),
      ],
    })
    const out = decide(named, NOW)
    expect(starts(out)).toEqual([])
    expect(
      out.events.some(
        (e) =>
          e.kind === 'run.no_room' &&
          String(e.task) === 'names-zai' &&
          e.why === 'pool-benched',
      ),
    ).toBe(true)
  })

  it('is refused when it pins its chain to a benched pool', () => {
    const pinned = state({
      queue: [...RUNNING.map((r) => r.task), row('pinned-to-luna', { pools: ['codex-luna'] })],
    })
    const out = decide(pinned, NOW)
    expect(starts(out)).toEqual([])
    expect(
      out.events.some(
        (e) =>
          e.kind === 'run.no_room' &&
          String(e.task) === 'pinned-to-luna' &&
          e.why === 'pool-benched',
      ),
    ).toBe(true)
  })
})
