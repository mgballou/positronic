import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import { reduce } from '../src/reduce.js'
import { eventId, instant, mins } from '../src/primitives.js'
import { pinnedChainFor } from '../src/task-agent.js'
import table from '../src/routing-table.json' with { type: 'json' }
import { dispatchState, NOW, routeTask, unroutedTask } from './fixtures/routing-dispatch/state.js'

describe('routing decisions at dispatch', () => {
  it('starts and records the table selection in the same tick', () => {
    const result = decide(dispatchState(routeTask()), NOW)
    const start = result.commands.find((command) => command.kind === 'start-task')

    expect(start).toMatchObject({
      kind: 'start-task',
      task: 'route-dispatch',
      routing: { model: table.lookup.family, effort: table.lookup.effort, source: 'table' },
    })
    expect(result.events).toContainEqual(
      expect.objectContaining({
        kind: 'routing.resolved',
        task: 'route-dispatch',
        workKind: 'lookup',
        model: table.lookup.family,
        effort: table.lookup.effort,
        source: 'table',
      }),
    )
  })

  it('records an explicit routing override when the row starts', () => {
    const task = {
      ...routeTask(),
      routingOverride: { family: 'sonnet', effort: 'high' as const },
    }
    const result = decide(dispatchState(task), NOW)

    expect(result.events).toContainEqual(
      expect.objectContaining({ kind: 'routing.resolved', model: 'sonnet', effort: 'high', source: 'override' }),
    )
  })

})

describe('the routing a dispatch records is the link it admitted', () => {
  it('records a runner fallback as the layer that chose it, never as a step-up', () => {
    const task = routeTask({ class: 'code' })
    const state = {
      ...dispatchState(task),
      taskAgents: {
        default: {},
        byClass: { code: [{ kind: 'codex' as const, model: 'gpt-6.1-sol', effort: 'high' as const }, { model: 'opus', effort: 'high' as const }] },
      },
      runnerFaults: [{ runner: 'codex', fault: 'codex-not-found' as const }],
    }
    const result = decide(state, NOW)

    expect(result.commands.find((command) => command.kind === 'start-task')).toMatchObject({
      chainIndex: 1,
      routing: { model: 'opus', effort: 'high', source: 'class-agent', chainIndex: 1 },
    })
    expect(result.events).toContainEqual(
      expect.objectContaining({ kind: 'routing.resolved', model: 'opus', effort: 'high', source: 'class-agent', chainIndex: 1 }),
    )
  })

  it.each([
    [{ default: {}, byClass: { code: { model: 'class-model', effort: 'high' as const } } }, 'class-model', 'high', 'class-agent'],
    [{ default: { model: 'default-model', effort: 'low' as const }, byClass: {} }, 'default-model', 'low', 'default-agent'],
  ])('records the class or default layer that won the first link', (taskAgents, model, effort, source) => {
    const result = decide({ ...dispatchState(routeTask({ class: 'code' })), taskAgents }, NOW)
    const start = result.commands.find((command) => command.kind === 'start-task')

    expect(start).toMatchObject({ routing: { model, effort, source } })
    expect(start?.kind === 'start-task' ? start.routing : null).not.toHaveProperty('chainIndex')
  })

  it('records the admitted link when the row agent outranks its routing override', () => {
    const task = routeTask({
      routingOverride: { family: 'sonnet', effort: 'high' },
      agent: { model: 'opus', effort: 'low' },
    })
    const state = dispatchState(task)
    const result = decide(state, NOW)
    const start = result.commands.find((command) => command.kind === 'start-task')
    const event = result.events.find((draft) => draft.kind === 'routing.resolved')
    if (start?.kind !== 'start-task' || start.routing === undefined || event?.kind !== 'routing.resolved') {
      throw new Error('expected a start and its routing record')
    }

    const admitted = pinnedChainFor(task, undefined, 'claude', undefined)[start.chainIndex ?? 0]
    expect(admitted).toEqual({ model: 'opus', effort: 'low' })
    expect(start.routing).toEqual({ workKind: 'lookup', model: 'opus', effort: 'low', source: 'row-agent' })
    const { at: _at, kind: _kind, task: _task, ...recorded } = event
    expect(recorded).toEqual(start.routing)
    expect(reduce(state, { ...event, id: eventId('admitted') }).routing?.at(-1)).toMatchObject(start.routing)
  })

})

describe('routing records at the edges of dispatch', () => {
  it('refuses a cross-runner override rather than starting it on the table runner', () => {
    const result = decide(dispatchState(routeTask({ workKind: 'code', routingOverride: { family: 'gpt-6.1-sol' } })), NOW)

    expect(result.commands.some((command) => command.kind === 'start-task')).toBe(false)
    expect(result.events).toContainEqual(
      expect.objectContaining({ kind: 'run.no_room', why: 'no-runner-serves-its-model' }),
    )
  })

  it('routes a recovered failed start through the same command and event', () => {
    const task = routeTask()
    const state = {
      ...dispatchState(task),
      phase: 'degraded' as const,
      fault: {
        fault: {
          kind: 'agent-start-refused' as const,
          agent: 'route-dispatch',
          task: task.id,
          attempts: 0,
          detail: 'route-dispatch did not become ready for input within 60000ms of starting.',
        },
        since: NOW,
        attempts: [],
      },
    }
    const result = decide(state, instant(NOW + mins(1)))

    expect(result.commands.find((command) => command.kind === 'start-task')).toMatchObject({
      task: 'route-dispatch',
      routing: { workKind: 'lookup', model: table.lookup.family, effort: table.lookup.effort, source: 'table' },
    })
    expect(result.events).toContainEqual(
      expect.objectContaining({ kind: 'routing.resolved', task: 'route-dispatch', source: 'table' }),
    )
  })

  it('does not record routing for a row without a work kind', () => {
    const result = decide(dispatchState(unroutedTask()), NOW)

    expect(result.events.some((event) => event.kind === 'routing.resolved')).toBe(false)
  })

  it('replays the dispatch routing event into run state', () => {
    const result = decide(dispatchState(routeTask()), NOW)
    const event = result.events.find((draft) => draft.kind === 'routing.resolved')

    expect(event).toBeDefined()
    if (event?.kind !== 'routing.resolved') return
    const state = reduce(dispatchState(routeTask()), { ...event, id: eventId('dispatch-route') })

    expect(state.routing).toContainEqual(
      expect.objectContaining({ task: 'route-dispatch', workKind: 'lookup', source: 'table' }),
    )
  })
})
