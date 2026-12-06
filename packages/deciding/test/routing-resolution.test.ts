import { describe, expect, it } from 'vitest'

import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import type { Event } from '../src/event.js'
import { reduce } from '../src/reduce.js'
import { recapDataFor } from '../src/recap.js'
import { routeFor, stepUp } from '../src/routing.js'
import table from '../src/routing-table.json' with { type: 'json' }
import { resolveTaskAgent } from '../src/task-agent.js'
import { eventId, instant, taskId, zone, costPerPoint, percent, mins } from '../src/primitives.js'

const seed = () =>
  EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_486_400_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  })

describe('routing before task agent resolution', () => {
  it('resolves every work kind through the real agent resolution path', () => {
    for (const [workKind, entry] of Object.entries(table)) {
      const resolution = resolveTaskAgent({ id: taskId('table-task'), workKind }, undefined)

      expect(resolution).toMatchObject({
        kind: 'resolved',
        agent: { model: entry.family, effort: entry.effort },
      })
      expect(resolution.kind === 'resolved' ? resolution.routing : null).toMatchObject({
        kind: 'routing.resolved',
        workKind,
        model: entry.family,
        effort: entry.effort,
        source: 'table',
      })
    }
  })

  it('keeps an explicit row agent above the routed family and effort, and records it', () => {
    const resolution = resolveTaskAgent(
      {
        id: taskId('override-task'),
        workKind: 'code',
        class: 'code',
        agent: { model: 'custom-model', effort: 'low' },
      },
      {
        default: { model: 'default-model', effort: 'medium' },
        byClass: { code: { model: 'class-model', effort: 'high' } },
      },
    )

    expect(resolution).toMatchObject({
      kind: 'resolved',
      agent: { model: 'custom-model', effort: 'low' },
      routing: { model: 'custom-model', effort: 'low', source: 'row-agent' },
    })
  })

  it('routes and records an explicit work-kind override through task resolution', () => {
    const task = {
      id: taskId('override-task'),
      workKind: 'lookup',
      routingOverride: { family: 'sonnet', effort: 'high' as const },
    }

    const resolution = resolveTaskAgent(task, undefined)

    expect(resolution).toMatchObject({ kind: 'resolved', agent: { model: 'sonnet', effort: 'high' } })
    expect(resolution.kind === 'resolved' ? resolution.routing : null).toMatchObject({
      kind: 'routing.resolved',
      workKind: 'lookup',
      model: 'sonnet',
      effort: 'high',
      source: 'override',
    })
  })

  it('uses and records the stepped-up family and effort', () => {
    const selection = stepUp(routeFor({ workKind: 'lookup' }, table), table)
    const resolution = resolveTaskAgent(
      { id: taskId('step-up-task'), workKind: 'lookup' },
      undefined,
      selection,
    )

    expect(resolution).toMatchObject({ kind: 'resolved', agent: { model: 'sonnet', effort: 'medium' } })
    expect(resolution.kind === 'resolved' ? resolution.routing : null).toMatchObject({
      kind: 'routing.resolved',
      workKind: 'lookup',
      model: 'sonnet',
      effort: 'medium',
      source: 'step-up',
    })
  })
})

describe('routing resolution replay and recap projection', () => {
  it('projects routing.resolved into the run and recap', () => {
    const event: Event = {
      kind: 'routing.resolved',
      task: taskId('route-code'),
      workKind: 'code',
      model: 'opus',
      effort: 'medium',
      source: 'table',
      id: eventId('routing-event'),
      at: instant(1),
    }
    const state = reduce(seed(), event)

    expect(state.routing).toEqual([
      {
        kind: 'routing.resolved',
        task: taskId('route-code'),
        workKind: 'code',
        model: 'opus',
        effort: 'medium',
        source: 'table',
        at: instant(1),
      },
    ])
    expect(recapDataFor(state).routing).toEqual(state.routing)
  })

  it('replays old logs that contain no routing.resolved events', () => {
    expect(replay([], seed()).routing).toEqual([])
  })
})
