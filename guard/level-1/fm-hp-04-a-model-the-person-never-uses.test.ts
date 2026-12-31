/**
 * **FM-HP-04: a row runs a model the person never uses, and it spends a window
 * other models share.**
 *
 * 3 October: two rows spent the Codex 5-hour window by 12:55 AM. 1 October:
 * eight visual rows ran on Sonnet. The catalog's test: queue a row on a refused
 * model and expect a refusal before it starts. The rule in code today: a row
 * whose runner cannot serve its model is refused by name before it starts, a
 * chain link that crosses is skipped, and the model a row names reaches the
 * pane as a flag. A model the person blocks in `taskAgents.blocked` never
 * starts: a row naming one is refused `model-blocked` before any pane opens,
 * a class or routed link on one is cut, and no step-up reaches one.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { limitDaemon } from '../../apps/daemon/test/fixtures/limit-daemon.js'
import { withoutStopTimes } from '../../apps/daemon/test/support/no-stop-time.js'
import { boot } from '../../apps/daemon/src/main.js'
import type { DaemonSession } from '../../apps/daemon/src/main.js'
import type { IntegrationAdapter } from '../../packages/deciding/src/integration-adapter.js'
import { selectRoute } from '../../packages/deciding/src/routing.js'
import { machineLocks } from '../../packages/locks/src/index.js'
import { liveObservation, superviseLiveRow } from '../../packages/runtime/src/supervision.js'
import type { Observation } from '../../packages/deciding/src/supervision.js'

import { decide } from '../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../packages/deciding/src/event.js'
import type { RunSeed } from '../../packages/deciding/src/event.js'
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
import { RELEASE_ROUTING_TABLE, argsFor, servedChainFor } from '../../packages/deciding/src/task-agent.js'
import type { TaskAgentsConfig } from '../../packages/deciding/src/task-agent.js'

const NOW = instant(Date.UTC(2026, 9, 3, 4, 55))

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

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
}

const ROW: Task = {
  id: taskId('visual-row'),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/x.md',
}

const tryStart = (row: Task, taskAgents: TaskAgentsConfig, taskKind = 'claude') =>
  decide(
    {
      ...EMPTY_RUN_STATE({ ...SEED, taskKind, taskAgents }),
      phase: 'dispatching',
      readings: ROOM,
      queue: [row],
    },
    NOW,
  )

const NONE: TaskAgentsConfig = { default: {}, byClass: {} }

describe('FM-HP-04: a row on a model its runner cannot serve never starts', () => {
  it('refuses a Claude model on a Codex run by name, and starts nothing', () => {
    const out = tryStart({ ...ROW, agent: { model: 'claude-opus-5' } }, NONE, 'codex')
    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([{ kind: 'run.no_room', why: 'no-runner-serves-its-model' }])
  })

  it('refuses a class whose only link is a GPT model on the Claude runner', () => {
    const render: TaskAgentsConfig = { default: {}, byClass: { render: { model: 'gpt-6-luna' } } }
    const out = tryStart({ ...ROW, class: 'render' }, render)
    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([{ kind: 'run.no_room', why: 'no-runner-serves-its-model' }])
  })

  it('skips a crossed link and starts on the link that serves the model', () => {
    const render: TaskAgentsConfig = {
      default: {},
      byClass: { render: [{ model: 'gpt-6-luna' }, { kind: 'codex', model: 'gpt-6-luna' }] },
    }
    const out = tryStart({ ...ROW, class: 'render' }, render)
    expect(out.commands).toMatchObject([{ kind: 'start-task', task: ROW.id }])
    // The launcher starts the first link of the served chain, as decide reads it.
    expect(servedChainFor({ ...ROW, class: 'render' }, render, 'claude')[0]).toEqual({
      kind: 'codex',
      model: 'gpt-6-luna',
    })
  })

  it('(control) starts a row whose model its runner serves', () => {
    const out = tryStart({ ...ROW, agent: { model: 'claude-opus-5' } }, NONE)
    expect(out.commands).toMatchObject([{ kind: 'start-task', task: ROW.id }])
  })
})

describe('FM-HP-04: the model a row names reaches the pane', () => {
  it('passes the model flag to each runner that has one', () => {
    expect(argsFor('claude', { model: 'claude-opus-5' })).toEqual(['--model', 'claude-opus-5'])
    expect(argsFor('codex', { model: 'gpt-5.6-luna' })).toContain('gpt-5.6-luna')
    expect(argsFor('cursor', { model: 'composer-2' })).toEqual(['--force', '--model', 'composer-2'])
  })

  it('starts a row that names no model with the routed model, as a flag, never the harness default', () => {
    const out = tryStart({ ...ROW, workKind: 'lookup' }, NONE)
    const start = out.commands.find((c) => c.kind === 'start-task')
    expect(start).toMatchObject({ kind: 'start-task', task: ROW.id, routing: { model: 'haiku', source: 'table' } })
    expect(out.events).toMatchObject([{ kind: 'routing.resolved', task: ROW.id, model: 'haiku' }])

    // The model the command carries is the one the launcher hands the pane as a flag.
    const routed = start?.kind === 'start-task' ? start.routing : undefined
    expect(argsFor('claude', { model: routed!.model, effort: routed!.effort })).toEqual([
      '--model',
      'haiku',
      '--effort',
      'low',
    ])
  })
})

describe('FM-HP-04: a model the person blocked never starts', () => {
  const BLOCK_SONNET: TaskAgentsConfig = { default: {}, byClass: {}, blocked: ['sonnet'] }

  it('refuses a row that names a blocked model by name, and starts nothing', () => {
    const out = tryStart({ ...ROW, agent: { model: 'claude-sonnet-4-5' } }, BLOCK_SONNET)
    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([{ kind: 'run.no_room', task: ROW.id, why: 'model-blocked' }])
  })

  it('refuses a routed row whose table model is blocked, rather than start the harness default', () => {
    const out = tryStart({ ...ROW, workKind: 'lookup' }, { default: {}, byClass: {}, blocked: ['haiku'] })
    expect(out.commands).toEqual([])
    expect(out.events).toMatchObject([{ kind: 'run.no_room', why: 'model-blocked' }])
  })

  it('cuts a blocked class link and starts on the next one', () => {
    const visual: TaskAgentsConfig = {
      ...BLOCK_SONNET,
      byClass: { visual: [{ model: 'sonnet' }, { model: 'claude-opus-5' }] },
    }
    const out = tryStart({ ...ROW, class: 'visual' }, visual)
    expect(out.commands).toMatchObject([{ kind: 'start-task', task: ROW.id }])
    expect(servedChainFor({ ...ROW, class: 'visual' }, visual, 'claude')[0]).toEqual({ model: 'claude-opus-5' })
  })

  it('(control) starts the same row when the list blocks another model', () => {
    const out = tryStart({ ...ROW, agent: { model: 'claude-sonnet-4-5' } }, { ...NONE, blocked: ['haiku'] })
    expect(out.commands).toMatchObject([{ kind: 'start-task', task: ROW.id }])
  })

  /** A research row stalls on sonnet; its routed step-up is opus. */
  const stepUps = (blocked: readonly string[] | undefined): readonly unknown[] => {
    const selection = selectRoute({ workKind: 'research' }, RELEASE_ROUTING_TABLE)!
    const route = {
      selection, chain: selection.chain, table: RELEASE_ROUTING_TABLE, fableEnabled: false,
      ...(blocked === undefined ? {} : { blocked }),
    }
    const observations: Observation[] = []
    for (let i = 0; i < 5; i += 1) {
      observations.push(liveObservation('Still busy: retry the same command', observations.at(-1), false))
    }
    let state: { stage: 0 | 1 | 2 | 3 | 4; stepUpsUsed: number } | undefined
    const stepped: unknown[] = []
    for (let call = 0; call < 4; call += 1) {
      const out = superviseLiveRow({
        at: NOW, origin: { kind: 'core', rule: 'fm-hp-04' } as never, causedBy: null, task: ROW.id,
        branch: 'work/visual-row', lastStatus: null,
        context: { row: 'normal' }, observations, ...(state === undefined ? {} : { state }), route,
      })
      stepped.push(...out.events.filter((event) => event.kind === 'task.stepped_up'))
      state = out.result.state
    }
    return stepped
  }

  it('never steps a stalled row up onto a blocked model', () => {
    expect(stepUps(['opus'])).toEqual([])
    // (control) The same stall steps up to opus when nothing blocks it.
    expect(stepUps(undefined)).toMatchObject([{ kind: 'task.stepped_up', fromModel: 'sonnet', toModel: 'opus' }])
  })
})

describe('FM-HP-04: the daemon refuses a row on a blocked model before any pane starts', () => {
  /**
   * The daemon's own boot and tick, with only the pane launch replaced: the
   * config names `taskAgents.blocked`, the lane's queue file names the row, and
   * the adapter records every start it is asked for.
   */
  const night = async (blocked: readonly string[], agent: { model: string } | null = { model: 'claude-sonnet-4-5' }) => {
    const scratch = await mkdtemp(join(tmpdir(), 'positronic-fm-hp-04-'))
    const home = join(scratch, 'home')
    const folder = join(scratch, 'instance')
    const state = join(scratch, 'state')
    const work = join(scratch, 'work')
    await Promise.all([mkdir(home), mkdir(join(folder, 'queue', 'night'), { recursive: true }), mkdir(work)])
    const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
    const config = withoutStopTimes(await questions(async () => answers.shift()!, home))
    config.run = { model: 'haiku', effort: 'low' }
    config.taskAgents = { default: {}, byClass: {}, blocked: [...blocked] }
    await writeConfig(config)
    await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify([{
      name: 'visual-row', brief: 'Paint the row.', cwd: work, lock: null, plan_minutes: 30, budget_minutes: 60,
      cost_budget: 1, ...(agent === null ? {} : { agent }),
    }]))
    const starts: string[] = []
    const adapter: IntegrationAdapter = {
      async start(request) {
        starts.push(`${request.name ?? ''} on ${request.model}`)
        return { runner: `fake:${request.name ?? ''}` }
      },
      readiness: () => ({ kind: 'ready' }),
      usage: () => null,
    }
    let session: DaemonSession | undefined
    try {
      session = await boot(['--config', folder, '--lane', 'night', '--run', 'night-blocked'], { HOME: home, XDG_STATE_HOME: state }, {
        locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
        taskAdapters: { claude: adapter },
        sendPrompt: async () => undefined,
        hasTaskPane: async () => true,
        observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
        probeHarness: async () => { throw new Error('no Herdr in this guard') },
        measureDisk: async () => 1n << 50n,
      })
      for (let tick = 0; tick < 3; tick += 1) {
        await session.readInputs()
        await session.observeTasks()
        await session.dispatch(await session.nextDecision())
      }
      return { starts, events: await session.log.events() }
    } finally {
      await session?.close()
      await rm(scratch, { recursive: true, force: true })
    }
  }

  it('logs `model-blocked` against the row, and asks no adapter to start a pane', async () => {
    const { starts, events } = await night(['sonnet'])
    expect(starts).toEqual([])
    expect(events.some((event) => event.kind === 'task.starting' || event.kind === 'task.started')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'run.no_room', task: 'visual-row', why: 'model-blocked' }))
  }, 60_000)

  it('(control) starts the same row on its model when the list blocks another', async () => {
    const { starts, events } = await night(['haiku'])
    expect(starts).toEqual(['visual-row on claude-sonnet-4-5'])
    expect(events.some((event) => event.kind === 'run.no_room' && event.why === 'model-blocked')).toBe(false)
  }, 60_000)

  it('passes a named model for a row with neither agent.model nor workKind', async () => {
    const { starts, events } = await night([], null)
    expect(starts).toEqual(['visual-row on haiku'])
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'task.started', task: 'visual-row', model: 'haiku',
    }))
  }, 60_000)

  it('refuses an unnamed row when its resolved model is blocked', async () => {
    const { starts, events } = await night(['haiku'], null)
    expect(starts).toEqual([])
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'queue.rowRefused', row: 'visual-row', why: expect.stringContaining('taskAgents.blocked'),
    }))
  }, 60_000)
})

it.each([true, false])('names or refuses an unnamed Codex model (default published: %s)', async (published) => {
  const at = '2026-12-12T23:00:00-05:00'
  const fx = await limitDaemon('explicit-codex-model', { at })
  let session: DaemonSession | undefined
  try {
    await fx.change((world) => {
      if (published) world.defaultModel = 'gpt-5.5'
      else delete world.defaultModel
    })
    session = await fx.open()
    await fx.add('unnamed')
    await fx.tick(session, at)
    const events = await fx.events(session)
    const { starts } = await fx.world()
    if (published) {
      expect(starts.map(({ name }) => name)).toEqual(['unnamed'])
      const args = starts[0]?.args ?? []
      expect(args).toContain('-m')
      expect(args[args.indexOf('-m') + 1]).toBe('gpt-5.5')
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'task.started', task: 'unnamed', model: 'gpt-5.5',
      }))
    } else {
      expect(starts).toEqual([])
      expect(session.state.running).toEqual([])
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'queue.rowRefused', row: 'unnamed', why: expect.stringContaining('set agent.model'),
      }))
    }
  } finally {
    await session?.close()
    await fx.close()
  }
}, 60_000)
