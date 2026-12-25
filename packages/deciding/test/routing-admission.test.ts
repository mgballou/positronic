import { describe, expect, it } from 'vitest'

import { ControlFileSchema, QueueRowSchema, WORK_KINDS } from '@positronic/records'

import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunState } from '../src/event.js'
import { costPerPoint, dollars, instant, mins, percent, taskId, zone } from '../src/primitives.js'
import { applyEdit } from '../src/queue.js'
import type { Task } from '../src/queue.js'
import table from '../src/routing-table.json' with { type: 'json' }
import { droppedLinksFor, pinnedChainFor, resolveTaskAgent } from '../src/task-agent.js'
import type { TaskAgentsConfig } from '../src/task-agent.js'

const NOW = instant(1_787_461_650_000)

const row = (id: string, fields: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  ...fields,
})

const stateWith = (queue: readonly Task[], taskAgents?: TaskAgentsConfig): RunState => ({
  ...EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_486_400_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  }),
  phase: 'dispatching',
  queue,
  ...(taskAgents === undefined ? {} : { taskAgents }),
})

const startsOf = (state: RunState) =>
  decide(state, NOW).commands.flatMap((command) =>
    command.kind === 'start-task' ? [command.task as string] : [],
  )

const refusalsOf = (state: RunState) =>
  decide(state, NOW).events.flatMap((event) =>
    event.kind === 'run.no_room' ? [{ task: event.task as string, why: event.why }] : [],
  )

const LUNA = { kind: 'codex' as const, model: 'gpt-6.1-luna', effort: 'high' as const }

describe('the visual prohibition holds after agent precedence', () => {
  it('refuses a visual row whose own agent names Luna', () => {
    const state = stateWith([row('paint', { workKind: 'visual', agent: LUNA })])

    expect(startsOf(state)).toEqual([])
    expect(refusalsOf(state)).toEqual([{ task: 'paint', why: 'work-kind-forbids-model' }])
  })

  it('refuses a visual row whose class chain and default name only Luna', () => {
    const state = stateWith([row('paint', { workKind: 'visual', class: 'art' })], {
      default: LUNA,
      byClass: { art: [LUNA, { ...LUNA, model: 'gpt-6-luna' }] },
    })

    expect(startsOf(state)).toEqual([])
    expect(refusalsOf(state)).toEqual([{ task: 'paint', why: 'work-kind-forbids-model' }])
  })

  it('refuses a visual row that reaches Luna only through the default', () => {
    const state = stateWith([row('paint', { workKind: 'visual' })], { default: LUNA, byClass: {} })

    expect(refusalsOf(state)).toEqual([{ task: 'paint', why: 'work-kind-forbids-model' }])
  })

  it('cuts a Luna fallback link from the chain the core and launcher walk', () => {
    const task = row('paint', { workKind: 'visual', class: 'art' })
    const taskAgents: TaskAgentsConfig = {
      default: {},
      byClass: { art: [{ model: 'opus', effort: 'high' }, LUNA] },
    }

    expect(pinnedChainFor(task, taskAgents, 'claude', undefined)).toEqual([
      { model: 'opus', effort: 'high' },
      { model: 'opus', effort: 'high' },
    ])
    expect(droppedLinksFor(task, taskAgents, 'claude')).toEqual([
      {
        runner: 'codex',
        model: 'gpt-6.1-luna',
        why: 'visual work cannot use gpt-6.1-luna: the routing table forbids luna',
      },
    ])
    expect(startsOf(stateWith([task], taskAgents))).toEqual(['paint'])
  })

  it('refuses the exported resolver a Luna row instead of returning it', () => {
    expect(
      resolveTaskAgent({ id: taskId('paint'), workKind: 'visual', agent: LUNA }, undefined),
    ).toEqual({
      kind: 'refused',
      why: 'visual work cannot use gpt-6.1-luna: the routing table forbids luna',
    })
  })
})

describe('an unknown work kind is a row refusal, not a failed tick', () => {
  it('refuses the misspelled row and still starts its valid neighbour', () => {
    const state = stateWith([row('typo', { workKind: 'lookpu' }), row('fine', { workKind: 'lookup' })])

    expect(startsOf(state)).toEqual(['fine'])
    expect(refusalsOf(state)).toEqual([{ task: 'typo', why: 'unknown-work-kind' }])
  })

  it('refuses the misspelling at the queue row and the amendment', () => {
    const queued = { id: 'typo', budget: 1, minutes: 10, lock: null, brief: 'b.md' }

    expect(QueueRowSchema.safeParse({ ...queued, workKind: 'lookpu' }).success).toBe(false)
    expect(QueueRowSchema.safeParse({ ...queued, workKind: 'lookup' }).success).toBe(true)
    expect(
      ControlFileSchema.safeParse({
        kind: 'amend',
        task: 'typo',
        patch: { workKind: 'lookpu' },
        origin: { kind: 'human', via: 'cli' },
      }).success,
    ).toBe(false)
  })

  it('names the same work kinds in the records contract and the release table', () => {
    expect([...WORK_KINDS].sort()).toEqual(Object.keys(table).sort())
  })
})

describe('the routing override is part of the persisted row', () => {
  const parsedTask = (fields: Record<string, unknown>): Task => {
    const parsed = QueueRowSchema.parse({
      id: 'look',
      budget: 1,
      minutes: 10,
      lock: null,
      brief: 'queue/briefs/look.md',
      ...fields,
    })
    const override = parsed.routingOverride
    return row(parsed.id, {
      ...(parsed.workKind === undefined ? {} : { workKind: parsed.workKind }),
      ...(override === undefined
        ? {}
        : {
            routingOverride: {
              ...(override.family === undefined ? {} : { family: override.family }),
              ...(override.effort === undefined ? {} : { effort: override.effort }),
              ...(override.chain === undefined ? {} : { chain: override.chain }),
            },
          }),
    })
  }

  it('starts a parsed queue row on its routing override', () => {
    const task = parsedTask({
      workKind: 'lookup',
      routingOverride: { family: 'sonnet', effort: 'high' },
    })
    const state = stateWith([task])
    const start = decide(state, NOW).commands.find((command) => command.kind === 'start-task')

    expect(start).toMatchObject({ kind: 'start-task', task: 'look' })
    const index = start?.kind === 'start-task' ? (start.chainIndex ?? 0) : -1
    expect(pinnedChainFor(task, undefined, 'claude', undefined)[index]).toEqual({
      model: 'sonnet',
      effort: 'high',
    })
  })

  it('refuses a malformed effort before resolving the runner', () => {
    expect(() =>
      parsedTask({ workKind: 'lookup', routingOverride: { family: 'sonnet', effort: 'high or max' } }),
    ).toThrow()
  })

  it('keeps a Codex model and its published effort through queue parsing and routing', () => {
    const task = parsedTask({
      workKind: 'lookup',
      routingOverride: { family: 'gpt-6.3-astra', effort: 'persistent' },
    })
    expect(pinnedChainFor(task, undefined, 'codex', undefined)[0]).toEqual({
      model: 'gpt-6.3-astra', effort: 'persistent',
    })
  })

  it('sets and clears the override through an amendment', () => {
    const queue = [{ kind: 'pending' as const, task: row('look', { workKind: 'lookup' }) }]
    const origin = { kind: 'human' as const, via: 'cli' as const }
    const patch = { routingOverride: { family: 'sonnet', effort: 'high' as const } }

    expect(
      ControlFileSchema.safeParse({ kind: 'amend', task: 'look', patch, origin, runId: 'run-1' }).success,
    ).toBe(true)
    const set = applyEdit(queue, { kind: 'amend', task: taskId('look'), patch, origin })
    expect(set.kind === 'applied' ? set.queue[0]?.task.routingOverride : null).toEqual(
      patch.routingOverride,
    )
    if (set.kind !== 'applied') return
    const cleared = applyEdit(set.queue, {
      kind: 'amend',
      task: taskId('look'),
      patch: { routingOverride: null },
      origin,
    })
    expect(cleared.kind === 'applied' && 'routingOverride' in (cleared.queue[0]?.task ?? {})).toBe(
      false,
    )
  })
})

describe('the resolver records the agent it returns', () => {
  const agents: TaskAgentsConfig = {
    default: { model: 'default-model', effort: 'medium' },
    byClass: { code: { model: 'class-model', effort: 'high' } },
  }

  it.each([
    [{ agent: { model: 'custom-model', effort: 'low' as const } }, 'custom-model', 'low', 'row-agent'],
    [{}, 'class-model', 'high', 'class-agent'],
  ])('records the row and class layers that won', (fields, model, effort, source) => {
    const resolution = resolveTaskAgent(
      { id: taskId('code-task'), workKind: 'code', class: 'code', ...fields },
      agents,
    )

    expect(resolution).toMatchObject({ kind: 'resolved', agent: { model, effort } })
    expect(resolution.kind === 'resolved' ? resolution.routing : null).toMatchObject({
      model,
      effort,
      source,
    })
  })

  it('records the default layer when no row or class names a model', () => {
    const resolution = resolveTaskAgent({ id: taskId('code-task'), workKind: 'code' }, agents)

    expect(resolution.kind === 'resolved' ? resolution.routing : null).toMatchObject({
      model: 'default-model',
      effort: 'medium',
      source: 'default-agent',
    })
  })

  it('refuses an unknown work kind instead of throwing', () => {
    expect(resolveTaskAgent({ id: taskId('typo'), workKind: 'lookpu' }, undefined)).toEqual({
      kind: 'refused',
      why: 'no routing entry for work kind: lookpu',
    })
  })
})
