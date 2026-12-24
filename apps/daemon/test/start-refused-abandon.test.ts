import { expect, it } from 'vitest'

import type { Event, EventDraft, RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, eventId, instant, mins, paneId, ruleId, taskId, zone, costPerPoint, dollars, percent, absPath } from '../../../packages/deciding/src/index.js'
import { reduce } from '../../../packages/deciding/src/event.js'
import { dispatchStartTasks } from '../src/dispatch.js'
import type { DaemonTaskRuntime } from '../src/dispatch.js'
import { foldStartFailures, liftRefusedStartHolds, refusedStartRecovery } from '../src/start-failures.js'
import { decide } from '../../../packages/deciding/src/decide.js'

const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 2, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const task = (id: string): Task => ({
  id: taskId(id), budget: dollars(5), minutes: mins(20), lock: null,
  brief: 'Start this task.', cwd: absPath('/tmp/task-workspace'), class: 'code',
})

function supervisor(paneExists = false) {
  const target = task('never-started')
  const helper = task('same-pool-finished')
  const spare = task('while-held')
  const state: RunState = {
    ...EMPTY_RUN_STATE(seed), queue: [target, helper, spare], taskKind: 'claude',
    taskAgents: { default: { kind: 'claude' }, byClass: { code: [{ kind: 'claude' }] } },
  }
  const events: Event[] = []
  let stateNow = state
  let now = 0
  let sequence = 0
  const runtime: DaemonTaskRuntime = {
    adapters: {
      claude: {
        start: async request => {
          if (request.name === String(target.id)) throw new Error('start refused')
          return { runner: `pane-${request.name}` }
        },
        readiness: () => ({ kind: 'ready' }), usage: () => null,
      },
    },
    now: () => now,
    replay: async () => stateNow,
    append: async (draft: EventDraft) => {
      const event = { ...draft, id: eventId(`start-refused-${++sequence}`) } as Event
      events.push(event)
      stateNow = reduce(stateNow, event)
    },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: 'ready' }),
    hasTaskPane: async () => paneExists,
    startFailureState: async () => foldStartFailures(events),
    supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  const run = async (id: Task['id'], at: number): Promise<void> => {
    now = at
    await dispatchStartTasks({
      phase: 'dispatching', events: [], commands: [{ kind: 'start-task', task: id, pool: 'pool-a' }],
    }, runtime)
  }
  const sentinel = async (at: number): Promise<void> => {
    now = at
    await runtime.append({
      at: instant(at), kind: 'sentinel.seen', task: helper.id, seenAt: instant(at),
      outcome: 'finished', next: '',
    })
  }
  return { target, helper, spare, events, run, sentinel }
}

const refusal = (task: string, at: number): Event => ({
  id: `refusal-${task}-${at}`, at, kind: 'task.start_attempt_failed', task,
  attempt: 1, message: 'agent start refused', screen: null,
  origin: { kind: 'core', rule: 'daemon-start-and-supervise' }, causedBy: null,
}) as Event

const refused = (task: string, times: readonly number[]): Event[] => times.map(at => refusal(task, at))

it('passes both gates, holds twice for ten minutes, and abandons without escalation', async () => {
  const fx = supervisor()
  await fx.run(fx.target.id, 0)
  await fx.run(fx.target.id, 5_000)
  await fx.run(fx.helper.id, 7_000)
  await fx.sentinel(8_000)
  await fx.run(fx.target.id, 10_000)
  expect(fx.events.some(event => event.kind === 'task.abandoned' && event.task === fx.target.id)).toBe(false)
  await fx.run(fx.spare.id, 20_000)
  await fx.run(fx.target.id, 609_999)
  expect(fx.events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === fx.target.id)).toHaveLength(3)
  await fx.run(fx.target.id, 610_000)
  expect(fx.events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === fx.target.id)).toHaveLength(4)
  await fx.run(fx.target.id, 1_210_000)
  expect(fx.events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === fx.target.id)).toHaveLength(5)
  expect(fx.events).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: fx.target.id, why: 'prompt-never-landed' }))
  expect(fx.events.filter(event => event.kind === 'fault.escalated')).toEqual([])
  expect(fx.events.some(event => event.kind === 'task.started' && event.task === fx.spare.id && Number(event.at) === 20_000)).toBe(true)
})

it('uses the existing terminal failure path when a task pane still exists', async () => {
  // A same-pool sentinel lands, so only the pane check sends the row down the terminal path.
  const fx = supervisor(true)
  await fx.run(fx.target.id, 0)
  await fx.run(fx.target.id, 5_000)
  await fx.run(fx.helper.id, 7_000)
  await fx.sentinel(8_000)
  await fx.run(fx.target.id, 10_000)
  expect(fx.events).toContainEqual(expect.objectContaining({ kind: 'task.start_failed', task: fx.target.id }))
  expect(fx.events.some(event => event.kind === 'task.abandoned' && event.why === 'prompt-never-landed')).toBe(false)
  expect(fx.events.filter(event => event.kind === 'fault.escalated')).toEqual([])
})

it('uses the existing terminal failure path without a same-pool sentinel', async () => {
  const fx = supervisor()
  await fx.run(fx.target.id, 0)
  await fx.run(fx.target.id, 5_000)
  await fx.run(fx.target.id, 10_000)
  expect(fx.events).toContainEqual(expect.objectContaining({ kind: 'task.start_failed', task: fx.target.id }))
  expect(fx.events.some(event => event.kind === 'task.abandoned' && event.why === 'prompt-never-landed')).toBe(false)
  expect(fx.events.filter(event => event.kind === 'fault.escalated')).toEqual([])
})

it('keeps another row eligible while the refused row is held', async () => {
  const fx = supervisor()
  await fx.run(fx.target.id, 0)
  await fx.run(fx.target.id, 5_000)
  await fx.run(fx.helper.id, 7_000)
  await fx.sentinel(8_000)
  await fx.run(fx.target.id, 10_000)
  await fx.run(fx.spare.id, 20_000)
  expect(fx.events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === fx.target.id)).toHaveLength(3)
  expect(fx.events.some(event => event.kind === 'task.started' && event.task === fx.spare.id)).toBe(true)
})

it('clears the ladder after a successful start so a later refusal begins at tier one', () => {
  const firstLadder = foldStartFailures([
    ...refused('restarted-row', [0, 5_000, 10_000]),
    { id: 'success', at: 20_000, kind: 'task.started', task: 'restarted-row', pane: 'pane-1' } as Event,
    refusal('restarted-row', 30_000),
  ])
  expect(firstLadder.rows['restarted-row']?.attempts).toEqual([{ at: 30_000, message: 'agent start refused' }])
  expect(refusedStartRecovery({ attempts: firstLadder.rows['restarted-row']!.attempts, now: 30_000, paneExists: false, samePoolSentinel: false }))
    .toEqual({ kind: 'retry' })
})

it('starts a fresh refusal order after the harness probe clears the ladders', () => {
  const folded = foldStartFailures([
    refusal('probed-row', 0),
    { id: 'probe-cleared', at: 5_000, kind: 'fault.cleared', why: 'Herdr answered the periodic start-failure probe' } as Event,
    refusal('probed-row', 10_000),
  ])
  expect(folded.refusalOrders).toEqual({ 'probed-row': 3 })
})

it('keeps dependents blocked after abandonment and leaves dead-afters reporting to the run', () => {
  const prerequisite = task('prerequisite')
  const dependent = { ...task('dependent'), preconditions: [{ kind: 'after' as const, tasks: [prerequisite.id] }] }
  const abandoned: Event = {
    id: 'abandoned', at: 20_000, kind: 'task.abandoned', task: prerequisite.id,
    why: 'prompt-never-landed', lastSignal: { kind: 'went-working', at: instant(20_000) },
  } as Event
  const events = [...refused('prerequisite', [0, 5_000, 10_000]), abandoned] as Event[]
  let state: RunState = { ...EMPTY_RUN_STATE(seed), phase: 'dispatching', queue: [dependent] }
  for (const event of events) state = reduce(state, event)
  expect(foldStartFailures(events).rows['prerequisite']?.outcome).toBe('abandoned')
  const next = decide(state, instant(30_000))
  expect(next.commands.some(command => command.kind === 'start-task' && command.task === dependent.id)).toBe(false)
  expect(next.commands).toContainEqual(expect.objectContaining({ kind: 'wake', prompt: 'queue-empty' }))
  expect(events.some(event => event.kind === 'fault.escalated')).toBe(false)
})

it('lets decide start the next row on a one-seat lane while the refused row is held', async () => {
  const target = task('target')
  const other = task('other')
  let stateNow: RunState = {
    ...EMPTY_RUN_STATE({ ...seed, concurrency: 1 }), phase: 'dispatching', queue: [target, other], taskKind: 'claude',
    taskAgents: { default: { kind: 'claude' }, byClass: { code: [{ kind: 'claude' }] } },
  }
  const events: Event[] = []
  let now = 0
  let sequence = 0
  const append = async (draft: EventDraft): Promise<void> => {
    const event = { ...draft, id: eventId(`one-seat-${++sequence}`) } as Event
    events.push(event)
    stateNow = reduce(stateNow, event)
  }
  const runtime: DaemonTaskRuntime = {
    adapters: {
      claude: {
        start: async request => {
          if (request.name === String(target.id)) throw new Error('start refused')
          return { runner: `pane-${request.name}` }
        },
        readiness: () => ({ kind: 'ready' }), usage: () => null,
      },
    },
    now: () => now, replay: async () => stateNow, append,
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: 'working' }),
    hasTaskPane: async () => false,
    startFailureState: async () => foldStartFailures(events),
    supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  const proposed: string[][] = []
  const tick = async (at: number): Promise<void> => {
    now = at
    // The daemon's tick lifts a hold whose ten minutes have passed before it decides.
    await liftRefusedStartHolds({ state: stateNow, startFailures: foldStartFailures(events), now: instant(at), append })
    const decision = decide(stateNow, instant(at))
    proposed.push(decision.commands.flatMap(command => command.kind === 'start-task' ? [String(command.task)] : []))
    await dispatchStartTasks(decision, runtime)
  }
  // A row on the same pool started before this run's refusals and lands its sentinel between them.
  await append({
    at: instant(-60_000), kind: 'task.started', task: taskId('earlier'), pane: paneId('pane-earlier'), pool: 'claude',
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
  })
  await tick(0)
  await append({ at: instant(2_000), kind: 'sentinel.seen', task: taskId('earlier'), seenAt: instant(2_000), outcome: 'finished', next: '' } as EventDraft)
  await tick(5_000)
  await tick(10_000)
  expect(events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === target.id)).toHaveLength(3)
  for (const at of [60_000, 300_000, 600_000]) await tick(at)
  expect(proposed.slice(-3)).toEqual([['other'], [], []])
  expect(events.some(event => event.kind === 'task.started' && event.task === other.id && Number(event.at) === 60_000)).toBe(true)
  expect(events.filter(event => event.kind === 'task.start_failed')).toEqual([])
  expect(stateNow.heldRows?.map(held => held.task)).toEqual([target.id])
  // `other` finishes; at 610 s the hold lifts, the fourth start is refused and the row is held again.
  await append({ at: instant(605_000), kind: 'sentinel.seen', task: other.id, seenAt: instant(605_000), outcome: 'finished', next: '' } as EventDraft)
  await tick(609_999)
  expect(proposed.at(-1)).toEqual([])
  await tick(610_000)
  expect(proposed.at(-1)).toEqual(['target'])
  expect(events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === target.id)).toHaveLength(4)
  expect(stateNow.heldRows?.map(held => held.task)).toEqual([target.id])
  await tick(1_210_000)
  expect(events.filter(event => event.kind === 'task.start_attempt_failed' && event.task === target.id)).toHaveLength(5)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: target.id, why: 'prompt-never-landed' }))
  expect(stateNow.heldRows).toEqual([])
  expect(events.filter(event => event.kind === 'fault.escalated')).toEqual([])
})

it('keeps a run open while its only waiting row sits out a refused-start hold', () => {
  const target = task('held-alone')
  const state: RunState = {
    ...EMPTY_RUN_STATE(seed), phase: 'armed', queue: [target],
    heldRows: [{ task: target.id, cwd: '/tmp/task-workspace', file: '', why: 'start-refused: 3 refused starts; held until 1970-01-01T00:10:10.000Z' }],
  }
  const next = decide(state, instant(60_000))
  expect(next.phase).toBe('armed')
  expect(next.commands.some(command => command.kind === 'start-task')).toBe(false)
})
