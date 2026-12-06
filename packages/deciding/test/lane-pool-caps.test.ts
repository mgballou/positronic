/**
 * A lane's own cap for each pool. Noon and night share one `pools` table, and
 * Codex cannot run by day, so the lane has to be able to say `codex: 0`
 * without the night losing its five.
 */

import { describe, expect, it } from 'vitest'

import { loadConfig, lanePools } from '../src/config.js'
import { decide, underfilledPools } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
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
import type { RunSeed, RunState, Task } from '../src/index.js'

const GLOBAL: Record<string, unknown> = {
  claude: { concurrency: 3 },
  gateway: { concurrency: 2 },
  codex: { concurrency: 5 },
  'codex-luna': { concurrency: 5, parent: 'codex' },
}

const config = (lanes: Record<string, unknown>, pools: unknown = GLOBAL) =>
  loadConfig({
    version: 1,
    agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
    zone: 'America/New_York',
    lanes,
    budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
    pools,
  })

const NOON = {
  cron: '0 12 * * *',
  until: '17:00',
  concurrency: 4,
  pools: { claude: 2, gateway: 2, codex: 0 },
}
const NIGHT = {
  cron: '0 0 * * *',
  until: '08:00',
  concurrency: 10,
  pools: { claude: 3, gateway: 2, codex: 5 },
}

describe('the lane pools field', () => {
  it('loads, and is absent on a lane that names none', () => {
    const out = config({
      noon: NOON,
      night: NIGHT,
      plain: { cron: '0 1 * * *', until: null, concurrency: 1 },
    })
    if (out.kind !== 'loaded') throw new Error(out.why)
    expect(out.config.lanes['noon']?.pools).toEqual({ claude: 2, gateway: 2, codex: 0 })
    expect(out.config.lanes['night']?.pools).toEqual({ claude: 3, gateway: 2, codex: 5 })
    expect(out.config.lanes['plain']?.pools).toBeUndefined()
  })

  it('refuses a pool the config does not declare, and a negative cap', () => {
    expect(config({ noon: { ...NOON, pools: { gemini: 1 } } }).kind).toBe('refused')
    expect(config({ noon: { ...NOON, pools: { claude: -1 } } }).kind).toBe('refused')
  })

  it('overlays only the pools the lane names', () => {
    const out = config({ noon: NOON })
    if (out.kind !== 'loaded' || out.config.pools === undefined) throw new Error('not loaded')
    const seen = lanePools(out.config.pools, NOON)
    expect(seen['claude']?.concurrency).toBe(2)
    expect(seen['codex']?.concurrency).toBe(0)
    expect(seen['codex-luna']?.concurrency).toBe(5)
    const night = lanePools(out.config.pools, { pools: { gateway: 1 } })
    expect(night['claude']?.concurrency).toBe(3)
    expect(lanePools(out.config.pools, {})).toBe(out.config.pools)
  })
})

/* ------------------------------------------------------------ admission -- */

const NOW = instant(1_787_461_650_000)
const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('pane'),
    paneState: 'working' as const,
  },
]

const task = (id: string, klass: string): Task => ({
  id: taskId(id),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/x.md',
  class: klass,
})

const seedFor = (concurrency: number, caps: Record<string, number>): RunSeed => {
  const out = config({ lane: { ...NOON, concurrency, pools: caps } })
  if (out.kind !== 'loaded' || out.config.pools === undefined) throw new Error('not loaded')
  return {
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: null,
    concurrency,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
    taskKind: 'claude',
    taskAgents: {
      default: {},
      byClass: {
        sonnet: { kind: 'claude', pool: 'claude' },
        cdx: { kind: 'codex', pool: 'codex' },
        luna: { kind: 'codex', pool: 'codex-luna' },
      },
    },
    pools: lanePools(out.config.pools, { pools: caps }),
  }
}

const runningOn = (t: Task, pool: string) => ({
  task: t,
  pane: paneId(`${t.id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

const stateOf = (
  seed: RunSeed,
  queue: Task[],
  running: ReturnType<typeof runningOn>[],
): RunState => ({
  ...EMPTY_RUN_STATE(seed),
  phase: 'dispatching',
  readings: ROOM,
  queue,
  started: running.map((r) => r.task.id),
  running,
})

const startedPools = (state: RunState): string[] =>
  decide(state, NOW).commands.flatMap((c) =>
    c.kind === 'start-task' && c.pool !== undefined ? [c.pool] : [],
  )

describe('admission against the lane cap', () => {
  it('noon with codex 0 starts no codex row, and the row waits rather than being refused', () => {
    const out = decide(
      stateOf(seedFor(4, { claude: 2, codex: 0 }), [task('a', 'cdx')], []),
      NOW,
    )
    expect(out.commands).toEqual([])
    const why = out.events.find((e) => e.kind === 'run.no_room')
    expect(why?.kind === 'run.no_room' ? [why.why, why.pool] : null).toEqual([
      'at-the-pool-cap',
      'codex',
    ])
    expect(out.events.some((e) => e.kind === 'queue.rowRefused')).toBe(false)
  })

  it('the night, with the same table, starts the codex row', () => {
    expect(
      startedPools(stateOf(seedFor(10, { claude: 3, codex: 5 }), [task('a', 'cdx')], [])),
    ).toEqual(['codex'])
  })

  it('night with claude 3 starts a fourth claude row only when one ends', () => {
    const seed = seedFor(10, { claude: 3, codex: 5 })
    const three = ['a', 'b', 'c'].map((n) => runningOn(task(n, 'sonnet'), 'claude'))
    const fourth = task('d', 'sonnet')
    expect(startedPools(stateOf(seed, [fourth], three))).toEqual([])
    expect(startedPools(stateOf(seed, [fourth], three.slice(1)))).toEqual(['claude'])
  })

  it("a sub-pool is bound by its parent's lane cap", () => {
    const seed = seedFor(10, { codex: 1 })
    const held = runningOn(task('a', 'luna'), 'codex-luna')
    expect(startedPools(stateOf(seed, [task('b', 'luna')], [held]))).toEqual([])
    expect(startedPools(stateOf(seed, [task('b', 'luna')], []))).toEqual(['codex-luna'])
  })

  it('a pool at 0 in the lane, and the pools under it, are not offered as free', () => {
    const idle = underfilledPools(stateOf(seedFor(4, { claude: 2, codex: 0 }), [], []), NOW)
    expect(idle.map((u) => [u.pool, u.free])).toEqual([
      ['claude', 2],
      ['gateway', 2],
    ])
  })
})
