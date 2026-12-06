/**
 * **FM-HP-04: a row runs a model the person never uses, and it spends a window
 * other models share.**
 *
 * 3 October: two rows spent the Codex 5-hour window by 12:55 AM. 1 October:
 * eight visual rows ran on Sonnet. The catalog's test: queue a row on a refused
 * model and expect a refusal before it starts. The rule in code today: a row
 * whose runner cannot serve its model is refused by name before it starts, a
 * chain link that crosses is skipped, and the model a row names reaches the
 * pane as a flag.
 */

import { describe, expect, it } from 'vitest'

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
import { argsFor, servedChainFor } from '../../packages/deciding/src/task-agent.js'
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
  it.todo('refuses a row on a model the person has blocked before it starts')
})
