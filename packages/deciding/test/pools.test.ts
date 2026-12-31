import { describe, expect, it } from 'vitest'

import { loadConfig } from '../src/config.js'
import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { reduce } from '../src/reduce.js'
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
  taskId,
  zone,
} from '../src/primitives.js'
import type { RunSeed, RunState, Task, TaskAgentsConfig } from '../src/index.js'

const baseConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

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

const luna: Task = {
  id: taskId('luna-running'),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/x.md',
}
const terra: Task = { ...luna, id: taskId('terra-next') }

const seed: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: {
    default: {},
    byClass: {
      luna: { kind: 'codex', pool: 'codex-luna', waitMinutes: 20 },
      terra: { kind: 'codex', pool: 'codex-terra', waitMinutes: 20 },
      render: [
        { kind: 'codex', pool: 'codex-luna', waitMinutes: 20 },
        { kind: 'codex', pool: 'codex-terra', waitMinutes: 20 },
      ],
    },
  },
  pools: {
    codex: { concurrency: 2 },
    'codex-luna': { concurrency: 3, parent: 'codex' },
    'codex-terra': { concurrency: 1, parent: 'codex' },
  },
}

const running = (task: Task, pool: string) => ({
  task,
  pane: paneId(`${task.id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

const state = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(seed),
  phase: 'dispatching',
  readings: ROOM,
  ...over,
})

describe('inference pool configuration', () => {
  it('loads strict named pools with parents', () => {
    const out = loadConfig(baseConfig({ pools: { codex: { concurrency: 3 } } }))
    expect(out.kind === 'loaded' ? out.config.pools : null).toEqual({
      codex: { concurrency: 3, arm: 'legacy' },
    })
  })

  it('refuses an unknown parent and a cycle at load time', () => {
    expect(
      loadConfig(baseConfig({ pools: { luna: { concurrency: 1, parent: 'codex' } } })).kind,
    ).toBe('refused')
    expect(
      loadConfig(
        baseConfig({
          pools: {
            a: { concurrency: 1, parent: 'b' },
            b: { concurrency: 1, parent: 'a' },
          },
        }),
      ).kind,
    ).toBe('refused')
  })

  it('keeps the legacy lane-only behavior when pools are absent', () => {
    const out = loadConfig(baseConfig())
    expect(out.kind === 'loaded' ? out.config.pools : null).toBeUndefined()
  })
})

describe('pool admission and chain waits', () => {
  it('refuses a full own pool with its name', () => {
    const out = decide(
      state({
        queue: [{ ...terra, class: 'terra' }],
        started: [luna.id],
        running: [running(luna, 'codex-terra')],
      }),
      NOW,
    )
    const refusal = out.events.find((event) => event.kind === 'run.no_room')
    expect(refusal?.kind === 'run.no_room' ? [refusal.why, refusal.pool] : null).toEqual([
      'at-the-pool-cap',
      'codex-terra',
    ])
  })

  it('refuses a full ancestor pool with the ancestor name', () => {
    const out = decide(
      state({
        queue: [{ ...terra, class: 'terra' }],
        started: [luna.id, taskId('another-luna')],
        running: [
          running(luna, 'codex-luna'),
          running({ ...luna, id: taskId('another-luna') }, 'codex-luna'),
        ],
      }),
      NOW,
    )
    const refusal = out.events.find((event) => event.kind === 'run.no_room')
    expect(refusal?.kind === 'run.no_room' ? [refusal.why, refusal.pool] : null).toEqual([
      'at-the-parent-pool-cap',
      'codex',
    ])
  })

  it('falls to terra after luna has been full for twenty minutes', () => {
    const waiting = state({
      queue: [{ ...terra, class: 'render' }],
      started: [luna.id],
      running: [running(luna, 'codex-luna')],
      pools: { ...seed.pools, 'codex-luna': { concurrency: 1, parent: 'codex' } },
      runnerWaits: [
        { task: terra.id, pool: 'codex-luna', chainIndex: 0, since: NOW, accountedSeconds: 0 },
      ],
      /** Luna is busy, not quiet, so the one thing decided is terra's start. */
      signals: [
        { task: luna.id, signals: [{ kind: 'pane-painted', at: instant(NOW + mins(19)) }] },
      ],
    })
    const out = decide(waiting, instant(NOW + mins(20)))
    expect(out.commands).toEqual([
      {
        kind: 'start-task',
        task: terra.id,
        pool: 'codex-terra',
        chainIndex: 1,
        waitedSeconds: 1200,
      },
    ])
    expect(out.events.map((event) => event.kind)).toEqual(['runner.fell'])
  })
})

describe('pool admission and chain waits', () => {
  it('records a wait before a full first link falls', () => {
    const out = decide(
      state({
        queue: [{ ...terra, class: 'render' }],
        started: [luna.id],
        running: [running(luna, 'codex-luna')],
        pools: { ...seed.pools, 'codex-luna': { concurrency: 1, parent: 'codex' } },
      }),
      NOW,
    )

    expect(out.events.map((event) => event.kind)).toEqual(['runner.waited', 'run.no_room'])
    expect(out.events[0]).toMatchObject({ pool: 'codex-luna', chainIndex: 0, waitedSeconds: 0 })
  })

  it('waits on a named pool rather than falling when no waitMinutes is set', () => {
    const out = decide(
      state({
        queue: [{ ...terra, class: 'render' }],
        started: [luna.id],
        running: [running(luna, 'codex-luna')],
        pools: { ...seed.pools, 'codex-luna': { concurrency: 1, parent: 'codex' } },
        taskAgents: {
          default: {},
          byClass: {
            render: [
              { kind: 'codex', pool: 'codex-luna' },
              { kind: 'codex', pool: 'codex-terra' },
            ],
          },
        },
      }),
      NOW,
    )

    expect(out.commands).toEqual([])
    expect(out.events.map((event) => event.kind)).toEqual(['runner.waited', 'run.no_room'])
    expect(out.events[0]).toMatchObject({ pool: 'codex-luna', chainIndex: 0 })
  })

  it('falls immediately when a named pool has explicit waitMinutes of zero', () => {
    const out = decide(
      state({
        queue: [{ ...terra, class: 'render' }],
        started: [luna.id],
        running: [running(luna, 'codex-luna')],
        pools: { ...seed.pools, 'codex-luna': { concurrency: 1, parent: 'codex' } },
        taskAgents: {
          default: {},
          byClass: {
            render: [
              { kind: 'codex', pool: 'codex-luna', waitMinutes: 0 },
              { kind: 'codex', pool: 'codex-terra' },
            ],
          },
        },
      }),
      NOW,
    )

    expect(out.commands).toEqual([
      {
        kind: 'start-task',
        task: terra.id,
        pool: 'codex-terra',
        chainIndex: 1,
        waitedSeconds: 0,
      },
    ])
    expect(out.events).toMatchObject([{ kind: 'runner.fell', waitedSeconds: 0 }])
  })
})

describe('pool admission and chain waits', () => {
  it('a row naming pool: gateway waits when gateway is full, not fall to claude', () => {
    const gatewaySeed: RunSeed = {
      ...seed,
      taskAgents: {
        default: {},
        byClass: {
          relay: { kind: 'codex', pool: 'gateway' },
        },
      },
      pools: { ...seed.pools, gateway: { concurrency: 1 } },
    }
    const gatewayTask: Task & { class: string; agent: { model: string; pool: string } } = {
      ...terra,
      id: taskId('crosscheck-contrast-test'),
      class: 'relay',
      agent: { model: 'relay-5.3', pool: 'gateway' },
    }
    const occupant: Task = { ...luna, id: taskId('gateway-running') }
    const out = decide(
      {
        ...EMPTY_RUN_STATE(gatewaySeed),
        phase: 'dispatching',
        readings: ROOM,
        queue: [gatewayTask],
        started: [occupant.id],
        running: [running(occupant, 'gateway')],
      },
      NOW,
    )

    expect(out.commands).toEqual([])
    const refusal = out.events.find((e) => e.kind === 'run.no_room')
    expect(refusal?.kind === 'run.no_room' ? [refusal.why, refusal.pool] : null).toEqual([
      'at-the-pool-cap',
      'gateway',
    ])
  })
})

const codeSeed: RunSeed = {
  ...seed,
  taskAgents: {
    default: {},
    byClass: {
      code: [
        { model: 'claude-opus-4-6[1m]', pool: 'claude', waitMinutes: 8 },
        { kind: 'codex', model: 'gpt-5.6-luna', pool: 'codex-luna' },
      ],
    },
  },
  pools: {
    claude: { concurrency: 1 },
    codex: { concurrency: 3 },
    'codex-luna': { concurrency: 3, parent: 'codex' },
  },
}

const brick: Task = {
  ...terra,
  id: taskId('brick-arena-live-split-screen'),
  class: 'code',
}
const claudeOccupant: Task = { ...luna, id: taskId('claude-running') }

/** The claude pool full, the row eight minutes and eleven seconds into its wait. */
const afterTheWait = (over: Partial<Task>) =>
  decide(
    {
      ...EMPTY_RUN_STATE(codeSeed),
      phase: 'dispatching',
      readings: ROOM,
      queue: [{ ...brick, ...over }],
      started: [claudeOccupant.id],
      running: [running(claudeOccupant, 'claude')],
      runnerWaits: [
        { task: brick.id, pool: 'claude', chainIndex: 0, since: NOW, accountedSeconds: 0 },
      ],
    },
    instant(NOW + 491_000),
  )

/**
 * **The night of 22 September, and the field that would have stopped it.**
 *
 * `2026-09-22-midnight`, the `code` class: `claude-opus-4-6[1m]` on the
 * `claude` pool with `waitMinutes: 8`, then `gpt-5.6-luna` on `codex-luna`.
 * `brick-arena-live-split-screen` waited the eight minutes out and fell —
 * `runner.fell`, `chainIndex: 0`, `nextPool: 'codex-luna'`,
 * `waitedSeconds: 491`, event `000000000646` — and started on Codex at
 * 12:12:30 AM, event `000000000648`. *"i cancelled bricks arena. i didnt tell
 * you to use codex tonight"*.
 *
 * The first case here is that fall, so the chain the pin cuts is the real one
 * and not a shape invented to be cut. The rest are what the pin does to it.
 */
describe('a row pinned to a set of pools', () => {
  it('falls to codex after the eight minutes, exactly as it did that night', () => {
    const out = afterTheWait({})

    expect(out.commands).toEqual([
      {
        kind: 'start-task',
        task: brick.id,
        pool: 'codex-luna',
        chainIndex: 1,
        waitedSeconds: 491,
      },
    ])
    expect(out.events).toMatchObject([
      { kind: 'runner.fell', pool: 'claude', nextPool: 'codex-luna', waitedSeconds: 491 },
    ])
  })

  it('keeps waiting on claude instead, when the row pins the chain to it', () => {
    /**
     * **This is the case the field exists for, and the one that goes red
     * without it**: the same chain, the same 491 seconds, and no `start-task`.
     *
     * The `runner.fell` here is *inside* the pin and is why this asserts the
     * pool on every event rather than the list of kinds. `runnerChainFor`
     * appends the bare default after a chain whose last link names a non-default
     * runner, and the bare default takes the run's own `taskKind` for its pool —
     * `claude`. So the pinned chain is two links, both Claude, and the row falls
     * from the configured model to the default one and then waits on a pool it
     * never leaves. That is the chain behaving normally within its bound, not
     * the pin leaking: the fall's `nextPool` is `claude`, where that night's was
     * `codex-luna`.
     */
    const out = afterTheWait({ pools: ['claude'] })

    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([
      { kind: 'runner.fell', pool: 'claude', nextPool: 'claude', waitedSeconds: 491 },
      { kind: 'runner.waited', pool: 'claude', waitedSeconds: 491 },
      { kind: 'run.no_room', why: 'at-the-pool-cap', pool: 'claude' },
    ])
    for (const event of out.events) {
      expect(['claude', undefined]).toContain(
        'pool' in event ? (event as { pool?: string }).pool : undefined,
      )
    }
  })

  it('still falls when the pin names the pool it would fall to', () => {
    /**
     * A pin is a bound on the chain, not a refusal to use it. `waitMinutes: 8`
     * means what it always meant inside the pin — which is the half of the
     * chain the hand-written `agent` block on every row threw away.
     */
    const out = afterTheWait({ pools: ['claude', 'codex-luna'] })

    expect(out.commands).toEqual([
      {
        kind: 'start-task',
        task: brick.id,
        pool: 'codex-luna',
        chainIndex: 1,
        waitedSeconds: 491,
      },
    ])
  })

  it('refuses by name when the pin leaves no runner at all', () => {
    /**
     * `codex` is `codex-luna`'s parent and is not `codex-luna`. The pin is
     * exact, so this row has nowhere to go — and it says so on the first tick
     * rather than waiting all night on a pool no link uses. No `runner.waited`
     * and no `runner.fell`: there is no pool to name in either.
     */
    const out = afterTheWait({ pools: ['codex'] })

    expect(out.commands).toEqual([])
    expect(out.events.map((e) => e.kind)).toEqual(['run.no_room'])
    const refusal = out.events[0]
    expect(refusal?.kind === 'run.no_room' ? [refusal.why, refusal.pool] : null).toEqual([
      'pin-names-no-runner',
      undefined,
    ])
  })

  it('starts on the pinned pool the moment it has room', () => {
    /** The wait is not a hold: the row takes the seat it was waiting for. */
    const out = decide(
      {
        ...EMPTY_RUN_STATE(codeSeed),
        phase: 'dispatching',
        readings: ROOM,
        queue: [{ ...brick, pools: ['claude'] }],
        runnerWaits: [
          { task: brick.id, pool: 'claude', chainIndex: 0, since: NOW, accountedSeconds: 0 },
        ],
      },
      instant(NOW + 491_000),
    )

    expect(out.commands).toEqual([
      { kind: 'start-task', task: brick.id, pool: 'claude', chainIndex: 0, waitedSeconds: 491 },
    ])
  })
})

/**
 * The adversarial review of 24 September, row 16. The door checks a row's raw
 * `agent`; the launcher starts the link merged over the default with a missing
 * `kind` filled from `taskKind`. A link whose merged pair cannot run is dropped
 * from the chain both read, and a row left with none is refused by name.
 */
describe('a chain whose runner cannot start its model', () => {
  const crossedSeed = (taskAgents: TaskAgentsConfig, taskKind = 'claude'): RunSeed => ({
    ...seed,
    taskKind,
    taskAgents,
  })
  const tryStart = (s: RunSeed, row: Task) =>
    decide(
      { ...EMPTY_RUN_STATE(s), phase: 'dispatching', readings: ROOM, queue: [row] },
      instant(NOW + 1000),
    )

  it('refuses a row whose only link is Claude on a GPT model', () => {
    const out = tryStart(
      crossedSeed({ default: {}, byClass: { render: { model: 'gpt-6-luna' } } }),
      { ...terra, class: 'render' },
    )
    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([
      { kind: 'run.no_room', why: 'no-runner-serves-its-model' },
    ])
  })

  it('refuses a row naming a Claude model when the run’s taskKind is codex', () => {
    const out = tryStart(crossedSeed({ default: {}, byClass: {} }, 'codex'), {
      ...terra,
      agent: { model: 'claude-opus-5' },
    })
    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([
      { kind: 'run.no_room', why: 'no-runner-serves-its-model' },
    ])
  })

  it('skips the crossed link and starts on the next one', () => {
    const out = tryStart(
      crossedSeed({
        default: {},
        byClass: {
          render: [{ model: 'gpt-6-luna' }, { kind: 'codex', model: 'gpt-6-luna' }],
        },
      }),
      { ...terra, class: 'render' },
    )
    expect(out.commands).toMatchObject([{ kind: 'start-task', task: terra.id, chainIndex: 0 }])
  })
})

describe('pool measurement', () => {
  it('folds start metadata into durable pool measurements', () => {
    const next = reduce(state({ queue: [terra] }), {
      id: eventId('terra-started'),
      at: NOW,
      kind: 'task.started',
      task: terra.id,
      pane: paneId('terra-pane'),
      model: null,
      effort: null,
      pool: 'codex-terra',
      chainIndex: 1,
      waitedSeconds: 1200,
      origin: { kind: 'core', rule: ruleId('test') },
      causedBy: null,
    })

    expect(next.running[0]).toMatchObject({
      pool: 'codex-terra',
      chainIndex: 1,
      waitedSeconds: 1200,
    })
    expect(next.poolStats).toEqual([
      {
        pool: 'codex-terra',
        starts: [{ chainIndex: 1, count: 1 }],
        waitedSeconds: 1200,
        saturationFalls: 0,
        faultFalls: 0,
      },
    ])
  })
})

describe('runner fault falls respect pool capacity', () => {
  const faultSeed: RunSeed = {
    ...seed,
    taskAgents: {
      default: {},
      byClass: {
        fallible: [{ kind: 'codex', pool: 'codex-luna' }, { pool: 'claude-pool' }],
      },
    },
    pools: {
      ...seed.pools,
      'claude-pool': { concurrency: 1 },
    },
  }

  const faultState = (over: Partial<RunState>): RunState => ({
    ...EMPTY_RUN_STATE(faultSeed),
    phase: 'dispatching',
    readings: ROOM,
    ...over,
  })

  const codexFault: RunState['runnerFaults'] = [{ runner: 'codex', fault: 'codex-not-found' }]

  it('starts in the fallback pool when the first link faults and the fallback has room', () => {
    const out = decide(
      faultState({
        queue: [{ ...luna, class: 'fallible' }],
        runnerFaults: codexFault,
      }),
      NOW,
    )

    expect(out.commands).toEqual([
      {
        kind: 'start-task',
        task: luna.id,
        pool: 'claude-pool',
        chainIndex: 1,
        waitedSeconds: 0,
      },
    ])
    expect(out.events.map((e) => e.kind)).toContain('runner.skipped')
  })

  it('refuses when the first link faults and the fallback pool is full', () => {
    const occupant = { ...terra, id: taskId('occupant') }
    const out = decide(
      faultState({
        queue: [{ ...luna, class: 'fallible' }],
        started: [occupant.id],
        running: [running(occupant, 'claude-pool')],
        runnerFaults: codexFault,
      }),
      NOW,
    )

    expect(out.commands).toEqual([])
    const refusal = out.events.find((e) => e.kind === 'run.no_room')
    expect(refusal?.kind === 'run.no_room' ? [refusal.why, refusal.pool] : null).toEqual([
      'at-the-pool-cap',
      'claude-pool',
    ])
  })

  it('counts both tasks when two fall into the same pool in one tick', () => {
    const alpha = { ...luna, id: taskId('alpha'), class: 'fallible' }
    const beta = { ...luna, id: taskId('beta'), class: 'fallible' }
    const out = decide(
      faultState({
        queue: [alpha, beta],
        runnerFaults: codexFault,
      }),
      NOW,
    )

    const starts = out.commands.filter((c) => c.kind === 'start-task')
    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({ task: alpha.id, pool: 'claude-pool', chainIndex: 1 })

    const refusal = out.events.find(
      (e) => e.kind === 'run.no_room' && 'task' in e && e.task === beta.id,
    )
    expect(refusal).toBeDefined()
    expect(refusal?.kind === 'run.no_room' ? refusal.pool : null).toBe('claude-pool')
  })
})

it('records a changed wait reason without refreshing the other wait or changing its display order', () => {
  const other = { ...luna, id: taskId('another-running-row') }
  const pending = [{ ...terra, class: 'terra' }, { ...luna, id: taskId('another-waiting-row'), class: 'luna' }]
  const pools = { ...seed.pools, 'codex-luna': { concurrency: 1, parent: 'codex' } }
  const initial = state({
    pools, queue: pending, started: [luna.id, other.id],
    running: [running(luna, 'codex-luna'), running(other, 'codex-terra')],
  })
  const fold = (before: RunState, decision: ReturnType<typeof decide>) =>
    decision.events.reduce((run, event, index) => reduce(run, { ...event, id: eventId(String(index)) }), before)
  const waiting = fold(initial, decide(initial, NOW))
  expect(waiting.runnerWaits.map(wait => wait.task)).toEqual(pending.map(task => task.id))

  const next = { ...waiting, pools: { ...pools, 'codex-terra': { concurrency: 2, parent: 'codex' } } }
  const changed = decide(next, instant(NOW + 2_000))
  expect(changed.events.filter(event => event.kind === 'runner.waited')).toMatchObject([
    { task: terra.id, pool: 'codex', since: NOW, waitedSeconds: 2 },
  ])
  expect(fold(next, changed).runnerWaits.map(wait => [wait.task, wait.since])).toEqual(
    pending.map(task => [task.id, NOW]),
  )
})
