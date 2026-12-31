import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished, vi } from 'vitest'

import type { Decided, EventDraft, RunSeed, RunState, Task, TaskAgentsConfig } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, queueView, reduce } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, decide, dollars, eventId, instant, lockId, mins, paneId, percent, ruleId, runId, taskId, zone } from '../../../packages/deciding/src/index.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'
import { chosenAgentAt, dispatchStartTasks, guardedSupervisionPrompt, superviseObservedRow } from '../src/dispatch.js'
import type { DaemonTaskRuntime } from '../src/dispatch.js'
import type { StartFailureState } from '../src/start-failures.js'

const seed: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 1,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const task: Task = {
  id: taskId('fallback-task'),
  budget: dollars(5),
  minutes: mins(20),
  lock: null,
  brief: 'Use the selected fallback runner.',
  cwd: absPath('/tmp/task-workspace'),
  class: 'code',
}

const agents: TaskAgentsConfig = {
  default: { kind: 'claude' },
  byClass: { code: [{ kind: 'codex' }, { kind: 'pi' }] },
}

const state: RunState = { ...EMPTY_RUN_STATE(seed), taskAgents: agents, taskKind: 'claude' }

it('selects the runner at the decision chain index', () => {
  expect(chosenAgentAt(task, state, 1)).toMatchObject({ kind: 'pi' })
})

it('records a failed supervision prompt instead of letting it escape the daemon tick', async () => {
  const events: EventDraft[] = []
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => 10, replay: async () => state,
    append: async (draft) => { events.push(draft) },
    sendPrompt: async () => { throw new Error('pane socket closed') },
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  await expect(guardedSupervisionPrompt(runtime, task, String(task.id), 'status-check')).resolves.toBeUndefined()
  expect(events).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'supervision prompt',
    message: expect.stringContaining('pane socket closed'),
  }))
})

it('resets the observation window after status and approach prompts before the row is stuck', async () => {
  const events: EventDraft[] = []
  let now = 10_000
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => now, replay: async () => state,
    append: async (draft) => { events.push(draft) }, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  let stuckRead = 0
  for (let read = 1; read <= 12; read += 1) {
    await superviseObservedRow(task, instant(0), state, 'Still busy: retry the same command', runtime, { row: 'normal' })
    now += 1_000
    if (events.some((event) => event.kind === 'task.stuck')) { stuckRead = read; break }
  }
  expect(stuckRead).toBe(12)
  expect(events.map((event) => event.kind)).toContain('task.status_asked')
  expect(events.map((event) => event.kind)).toContain('task.approach_asked')
  expect(events.map((event) => event.kind)).toContain('task.stuck')
})

/** Drive one row a second at a time. `screen` draws its pane, given the last prompt and the seconds since; `working` says what Herdr reports. */
async function superviseIdleRow(input: {
  readonly until: number
  readonly screen: (prompt: string, since: number, ask: number) => string
  readonly working?: (since: number, now: number) => boolean
}) {
  const events: EventDraft[] = []
  let now = 0, sentAt = 0, prompt = '', asks = 0
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => now * 1_000, replay: async () => state,
    append: async (draft) => { events.push(draft) },
    sendPrompt: async (_row, body) => { prompt = body; sentAt = now; asks += 1 },
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  for (; now <= input.until; now += 1) {
    const since = now - sentAt
    const screen = asks === 0 ? 'Finished the work.' : input.screen(prompt, since, asks)
    await superviseObservedRow(task, instant(0), state, screen, runtime, runtime.autonomy, asks > 0 && (input.working?.(since, now) ?? false))
  }
  const steps = events.flatMap(({ kind, at }) => /^task\.(status_asked|approach_asked|stuck)$/.test(kind) ? [`${kind} ${Number(at) / 1_000}`] : [])
  const reported = events.flatMap(event => event.kind === 'task.stuck' ? [event.lastStatus] : [])
  return { steps, reported }
}

const wrapped = (text: string, width: number): string => text.replace(new RegExp(`(.{${width}})`, 'g'), '$1\n')

it('asks an idle row that answers twice in 26 minutes, then gives it up and reports it once', async () => {
  const row = await superviseIdleRow({
    until: 26 * 60,
    screen: (prompt, since, ask) => `› ${prompt}\n${since < 3 ? '' : `\n• The sentinel path is read-only (${ask}).\n`}\n› Ask for anything`,
    // Each answer takes three seconds. The daemon's own nudge makes the agent work once more at 25 minutes.
    working: (since, now) => since < 3 || (now >= 1_500 && now < 1_503),
  })
  expect(row.steps).toEqual(['task.status_asked 3', 'task.approach_asked 126', 'task.stuck 249'])
  expect(row.reported).toEqual([expect.stringContaining('The sentinel path is read-only (2).')])
})

it.each([60, 72, 80].flatMap((width) => [{ width, late: 0, approach: 7, stuck: 11 }, { width, late: 2, approach: 126, stuck: 249 }]))(
  'asks a silent row to change its approach when its question wraps at $width columns and shows $late s late', async ({ width, late, approach, stuck }) => {
    const row = await superviseIdleRow({
      until: 26 * 60, screen: (prompt, since) => since <= late ? 'Finished the work.' : `Finished the work.\n${wrapped(`› ${prompt}`, width)}\n\n› `,
    })
    expect(row.steps).toEqual(['task.status_asked 3', `task.approach_asked ${approach}`, `task.stuck ${stuck}`])
  })

it('starts the asks over for a row that works for longer than an answer takes', async () => {
  const row = await superviseIdleRow({
    until: 26 * 60, screen: (_prompt, since) => since < 90 ? `Compiling, ${since} s` : 'Compiled.', working: (since) => since < 90,
  })
  expect(row.steps.length).toBeGreaterThan(8)
  expect(row.steps.every((step) => step.startsWith('task.status_asked'))).toBe(true)
  expect(row.reported).toEqual([])
})

it('credits late output from an unreported agent without crediting a wrapped question', async () => {
  const events: EventDraft[] = []
  let now = 0
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => now, replay: async () => state,
    append: async (draft) => { events.push(draft) }, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  const waiting = 'Waiting for a dependency.\n\n› Ready'
  const read = async (seconds: number, screen = waiting) => {
    now = seconds * 1_000
    return superviseObservedRow(task, instant(0), state, screen, runtime, runtime.autonomy)
  }
  const prompt = render(promptFor('status-check'), { task: String(task.id) }).body
  for (let second = 0; second <= 4; second += 1) await read(second)
  expect(await read(64, `Waiting for a dependency.\n  ${wrapped(`› ${prompt}`, 60)}\n\n› Ready`)).toBe(false)
  expect(await read(65, 'The dependency is up.\n› Ready')).toBe(true)
  for (let second = 66; second <= 70; second += 1) await read(second, 'The dependency is up.\n› Ready')

  expect(events.flatMap(({ kind }) => /^task\.(status_asked|supervision_resumed|approach_asked|stuck)$/.test(kind) ? [kind] : []))
    .toEqual(['task.status_asked', 'task.supervision_resumed', 'task.status_asked'])
})

it('leaves a quiet editor alone for twenty minutes, then asks when edits repeat', async ({ onTestFinished }) => {
  const folder = await mkdtemp(join(tmpdir(), 'quiet-row-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const row = { ...task, cwd: absPath(folder) }
  const events: EventDraft[] = []
  let now = 0
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => now, replay: async () => state,
    append: async (draft) => { events.push(draft) }, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  const read = async (minute: number, content = String(minute)) => {
    now = Number(mins(minute))
    const path = join(folder, 'code.ts')
    await writeFile(path, content)
    await utimes(path, now / 1000, now / 1000)
    await superviseObservedRow(row, 0, state, 'Working', runtime, runtime.autonomy)
  }
  await superviseObservedRow(row, 0, state, 'Working', runtime, runtime.autonomy)
  for (let minute = 1; minute <= 21; minute++) await read(minute)
  expect(events.map((event) => event.kind)).not.toContain('task.status_asked')
  const changes = () => events.filter((event) => event.kind === 'progress.seen' && event.signal.kind === 'new-diff-ground')
  expect(changes()).toHaveLength(5)
  expect(events.filter((event) => event.kind === 'signal.seen')).toHaveLength(5)
  for (let minute = 22; minute <= 50; minute++) {
    await read(minute, minute % 2 === 0 ? '1' : '6')
  }
  expect(changes()).toHaveLength(5)
  expect(events.map((event) => event.kind)).toContain('task.status_asked')
})

async function quietRow(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const folder = await mkdtemp(join(tmpdir(), 'quiet-row-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const row = { ...task, cwd: absPath(folder) }
  const events: EventDraft[] = []
  let now = 0
  let current = state
  const runtime = {
    adapters: {}, now: () => now, replay: async () => current,
    append: async (draft: EventDraft) => {
      events.push(draft)
      current = reduce(current, { ...draft, id: eventId(String(events.length)) })
    },
    sendPrompt: async () => undefined, observePane: async () => ({ kind: 'closed' as const }),
    supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' as const },
    rowProgress: async () => events.filter((event) => event.kind === 'progress.seen'),
  } satisfies DaemonTaskRuntime
  return {
    folder, row, events, runtime,
    read: async (at: number, filename?: string, contents = String(at)) => {
      now = at
      if (filename !== undefined) {
        const file = join(folder, filename)
        await writeFile(file, contents)
        await utimes(file, at / 1000, at / 1000)
      }
      await superviseObservedRow(row, 0, current, 'Working', runtime, runtime.autonomy)
    },
  }
}

it('samples a first edit after two empty observations before asking for status', async ({ onTestFinished }) => {
  const { read, events } = await quietRow(onTestFinished)
  await read(0)
  await read(1_000)
  for (let second = 2; second <= 12; second++) await read(second * 1000, 'code.ts')
  expect(events.filter((event) => event.kind === 'signal.seen')).toHaveLength(1)
  expect(events.map((event) => event.kind)).not.toContain('task.status_asked')
})

it.each(['file', 'tip'])('credits an unchanged %s only once across supervision restarts', async (kind) => {
  const { folder, read, events, runtime } = await quietRow(onTestFinished)
  if (kind === 'tip') {
    await mkdir(join(folder, '.git'))
    await writeFile(join(folder, 'git'), '#!/bin/sh\necho "1 abc"\n', { mode: 0o755 })
    vi.stubEnv('PATH', folder)
    onTestFinished(() => { vi.unstubAllEnvs() })
  }
  await read(0)
  await read(1_000, kind === 'file' ? 'code.ts' : undefined)
  for (const minute of [10, 30, 60]) {
    runtime.supervision.clear()
    await read(mins(minute))
  }
  expect(events.filter((event) => event.kind === 'signal.seen').map((event) => event.at)).toEqual([1000])
})

it('takes no local edit as progress for a row that works on another machine', async ({ onTestFinished }) => {
  const { read, events, runtime } = await quietRow(onTestFinished)
  Object.assign(runtime, { runsElsewhere: async () => true })
  await read(0)
  for (let second = 1; second <= 12; second++) await read(second * 1000, 'code.ts')
  expect(events.filter((event) => event.kind === 'signal.seen')).toHaveLength(0)
  expect(events.map((event) => event.kind)).toContain('task.status_asked')
})

it('remembers an already sampled version after a restart and a rewrite', async ({ onTestFinished }) => {
  const { read, events, runtime } = await quietRow(onTestFinished)
  await read(0)
  await read(1_000, 'code.ts', 'first')
  await read(mins(6), 'code.ts', 'second')
  runtime.supervision.clear()
  await read(mins(12), 'code.ts', 'first')
  expect(events.filter((event) => event.kind === 'signal.seen').map((event) => event.at)).toEqual([1000, mins(6)])
})

it.each(['server.log', 'generated.ts'])('asks a quiet row even when a background writer keeps changing %s', async (file) => {
  const { read, events } = await quietRow(onTestFinished)
  await read(0)
  for (let minute = 1; minute <= 60; minute++) await read(mins(minute), file)
  expect(events.map((event) => event.kind)).toContain('task.status_asked')
  if (file === 'server.log') expect(events.filter((event) => event.kind === 'signal.seen')).toHaveLength(0)
})

it('samples an edit that appears after staged supervision reached stuck', async ({ onTestFinished }) => {
  const { read, events } = await quietRow(onTestFinished)
  for (let second = 0; second < 12; second++) await read(second * 1000)
  expect(events.map((event) => event.kind)).toContain('task.stuck')
  await read(12_000, 'code.ts')
  expect(events.filter((event) => event.kind === 'signal.seen').map((event) => event.at)).toEqual([12_000])
})

it.each(['same', 'symlink', 'nested', 'fallback'])('ignores workspace activity when another row uses the %s folder', async (scope) => {
  const { folder, row, runtime, events } = await quietRow(onTestFinished)
  const nested = join(folder, 'nested')
  const alias = join(folder, 'alias')
  await mkdir(nested)
  await symlink(folder, alias)
  const cwd = scope === 'same' ? folder : scope === 'symlink' ? alias : nested
  const other: Task = {
    id: taskId('other-row'), budget: task.budget, minutes: task.minutes, lock: null, brief: task.brief,
    ...(scope === 'fallback' ? {} : { cwd: absPath(cwd) }),
  }
  const shared = {
    ...state,
    running: [{ task: other, pane: paneId('other-pane'), since: instant(0) }],
  }
  let now = 0
  const sharedRuntime = { ...runtime, agentRepo: folder, now: () => now }
  const file = join(cwd, 'generated.ts')
  for (let second = 0; second < 12; second++) {
    now = second * 1000
    await writeFile(file, String(second))
    await utimes(file, second, second)
    await superviseObservedRow(row, 0, shared, 'Working', sharedRuntime, sharedRuntime.autonomy)
  }
  expect(events.filter((event) => event.kind === 'signal.seen')).toHaveLength(0)
  expect(events.map((event) => event.kind)).toContain('task.status_asked')
})

const routedState = (workKind: string, model: string, effort: 'high', source: 'table' | 'row-agent' = 'table'): RunState => ({
  ...state,
  routing: [{ at: instant(1), kind: 'routing.resolved', task: task.id, workKind, model, effort, source }],
})

/** Read one stalled screen per second of fake wall clock until `reads` have run. */
async function stallRoutedRow(
  routed: Task, from: RunState, autonomy: { readonly row: 'normal' | 'deep' }, fableEnabled: boolean | undefined, reads: number,
): Promise<EventDraft[]> {
  const events: EventDraft[] = []
  let now = 10_000
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => now, replay: async () => from,
    append: async (draft) => { events.push(draft) }, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy,
    ...(fableEnabled === undefined ? {} : { fableEnabled }),
  }
  for (let read = 1; read <= reads; read += 1) {
    await superviseObservedRow(routed, instant(0), from, 'Still busy: retry the same command', runtime, autonomy)
    now += 1_000
  }
  return events
}

it('steps a stalled routed row up its chain and records the model and effort it left and reached', async () => {
  const routed: Task = { ...task, workKind: 'research' }
  const events = await stallRoutedRow(routed, routedState('research', 'sonnet', 'high'), { row: 'normal' }, undefined, 14)
  const stepped = events.filter((event) => event.kind === 'task.stepped_up')
  expect(stepped).toEqual([expect.objectContaining({
    task: task.id, fromModel: 'sonnet', fromEffort: 'high', toModel: 'opus', toEffort: 'high',
  })])
  expect(events.map((event) => event.kind).filter((kind) => kind === 'task.status_asked' || kind === 'task.approach_asked'))
    .toEqual(['task.status_asked', 'task.approach_asked'])
})

it('never steps a deep row to Fable while supervision.fable.enabled is unset or false', async () => {
  const routed: Task = { ...task, workKind: 'open-code' }
  for (const fableEnabled of [undefined, false]) {
    const events = await stallRoutedRow(routed, routedState('open-code', 'opus', 'high'), { row: 'deep' }, fableEnabled, 24)
    const stepped = events.filter((event) => event.kind === 'task.stepped_up')
    expect(stepped).toEqual([expect.objectContaining({ fromModel: 'opus', fromEffort: 'high', toModel: 'opus', toEffort: 'xhigh' })])
    expect(JSON.stringify(events)).not.toContain('fable')
    expect(events.map((event) => event.kind)).toContain('task.stuck')
  }
})

it('steps a deep row on to Fable when supervision.fable.enabled is true', async () => {
  const routed: Task = { ...task, workKind: 'open-code' }
  const events = await stallRoutedRow(routed, routedState('open-code', 'opus', 'high'), { row: 'deep' }, true, 24)
  expect(events.filter((event) => event.kind === 'task.stepped_up')).toEqual([
    expect.objectContaining({ fromModel: 'opus', fromEffort: 'high', toModel: 'opus', toEffort: 'xhigh' }),
    expect.objectContaining({ fromModel: 'opus', fromEffort: 'xhigh', toModel: 'fable', toEffort: 'high' }),
  ])
})

it('does not step up a row whose agent, not the route, chose its model', async () => {
  const routed: Task = { ...task, workKind: 'research' }
  const events = await stallRoutedRow(routed, routedState('research', 'sonnet', 'high', 'row-agent'), { row: 'normal' }, undefined, 14)
  expect(events.map((event) => event.kind)).not.toContain('task.stepped_up')
  expect(events.map((event) => event.kind)).toContain('task.stuck')
})

it('backs off failed task starts and records the terminal reason after three attempts', async () => {
  const events: EventDraft[] = []
  let starts = 0
  let history: Array<{ at: number; message?: string; code?: string }> = [{ at: 9_000 }]
  const nextTask = { ...task, id: taskId('row-d') }
  let stateNow: RunState = { ...state, queue: [task, nextTask] }
  let cleanupCalls = 0
  const adapter = {
    start: async () => { starts += 1; return { runner: 'pane-1' } },
    readiness: () => ({ kind: 'ready' as const }), usage: () => null,
  }
  const runtime: DaemonTaskRuntime = {
    adapters: { claude: adapter }, now: () => 10_000, replay: async () => stateNow,
    append: async (draft) => {
      events.push(draft)
      if (draft.kind === 'task.start_failed') stateNow = reduce(stateNow, { ...draft, id: eventId('failed-start') })
    }, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
    startFailureState: async () => ({
      rows: { [String(task.id)]: { attempts: history, outcome: 'starting' } },
      abandonedStreak: 0, harnessFault: false, streakFault: false, probeFailures: 0,
      lastProbeAt: Number.NEGATIVE_INFINITY, recapAttempts: {}, recapTriggers: {}, recapFailures: {},
      recapLastFailureAt: {},
    }), cleanupTask: async () => { cleanupCalls += 1 },
  }
  const decision = { phase: 'dispatching' as const, events: [], commands: [{ kind: 'start-task' as const, task: task.id }] }
  await dispatchStartTasks(decision, runtime)
  expect(starts).toBe(0)
  history = [
    { at: 9_000, message: 'first write failed', code: 'EIO' },
    { at: 8_000, message: 'second write failed', code: 'EIO' },
    { at: 7_000, message: 'task.started write failed', code: 'EIO' },
  ]
  await dispatchStartTasks(decision, runtime)
  expect(starts).toBe(0)
  expect(events).toContainEqual(expect.objectContaining({
    kind: 'task.start_failed', task: task.id, attempts: 3, code: 'EIO', message: 'EIO: task.started write failed',
  }))
  expect(cleanupCalls).toBe(1)
  expect(queueView(stateNow)[0]).toMatchObject({ kind: 'resolved', completion: { kind: 'abandoned', why: 'start-failed' } })
  expect(decide({ ...stateNow, phase: 'dispatching' }, instant(10_000)).commands)
    .toContainEqual(expect.objectContaining({ kind: 'start-task', task: nextTask.id }))
})

it('abandons the third consecutive row and escalates without blocking dispatch', async () => {
  const events: EventDraft[] = []
  const wakes: string[] = []
  const nextTask = { ...task, id: taskId('row-d') }
  let stateNow: RunState = { ...state, queue: [task, nextTask] }
  const history = [
    { at: 7_000, message: 'first attempt failed', code: 'EIO' },
    { at: 8_000, message: 'second attempt failed', code: 'EIO' },
    { at: 9_000, message: 'third attempt failed', code: 'EIO' },
  ]
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => 10_000, replay: async () => stateNow,
    append: async (draft) => {
      events.push(draft)
      if (draft.kind === 'task.start_failed') stateNow = reduce(stateNow, { ...draft, id: eventId('failed-third-row') })
    },
    sendPrompt: async () => undefined, observePane: async () => ({ kind: 'closed' }),
    supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
    startFailureState: async () => ({
      rows: { [String(task.id)]: { attempts: history, outcome: 'starting' } },
      abandonedStreak: 2, harnessFault: false, streakFault: false, probeFailures: 0,
      lastProbeAt: Number.NEGATIVE_INFINITY, recapAttempts: {}, recapTriggers: {}, recapFailures: {},
      recapLastFailureAt: {},
    } satisfies StartFailureState),
    wakePrompt: async (prompt) => { wakes.push(prompt) },
  }
  await dispatchStartTasks({
    phase: 'dispatching', events: [], commands: [{ kind: 'start-task', task: task.id }],
  }, runtime)
  expect(events.some((event) => event.kind === 'task.start_failed')).toBe(true)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'fault.escalated', prompt: 'recover-unknown-state' }))
  expect(wakes).toEqual(['recover-unknown-state'])
  expect(stateNow.fault).toBeNull()
  expect(queueView(stateNow).map((row) => [row.task.id, row.kind])).toEqual([
    [task.id, 'resolved'], [nextTask.id, 'pending'],
  ])
  expect(decide({ ...stateNow, phase: 'dispatching' }, instant(10_000)).commands)
    .toContainEqual(expect.objectContaining({ kind: 'start-task', task: nextTask.id }))
})

it('persists decision recovery events before dispatching commands', async () => {
  const event: EventDraft = {
    at: instant(1),
    kind: 'runner.probed',
    faults: [{ runner: 'codex', fault: 'codex-usage-limit' }],
    origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') },
    causedBy: null,
  }
  const decision: Decided = { phase: 'dispatching', commands: [], events: [event] }
  const events: EventDraft[] = []
  const runtime: DaemonTaskRuntime = {
    adapters: {},
    now: () => 1,
    replay: async () => state,
    append: async (draft) => { events.push(draft) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
    supervision: new Map(),
    paneFaults: new Map(),
    autonomy: { row: 'normal' },
  }

  await dispatchStartTasks(decision, runtime)

  expect(events).toEqual([event])
})

it('delivers a due usage-limit continuation in the existing task pane', async () => {
  const pane = paneId('work:continue')
  const held: RunState = {
    ...state,
    runId: runId('run-continue'),
    running: [{ task, pane, since: instant(1) }],
  }
  const decision: Decided = {
    phase: 'dispatching',
    commands: [{ kind: 'continue', task: task.id, pane }],
    events: [],
  }
  const prompts: Array<{ name: string; text: string }> = []
  const events: EventDraft[] = []
  const runtime: DaemonTaskRuntime = {
    adapters: {},
    now: () => 2,
    replay: async () => held,
    append: async (draft) => { events.push(draft) },
    sendPrompt: async (name, text) => { prompts.push({ name, text }) },
    observePane: async () => ({ kind: 'closed' }),
    supervision: new Map(),
    paneFaults: new Map(),
    autonomy: { row: 'normal' },
  }

  await dispatchStartTasks(decision, runtime)

  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatchObject({ name: String(task.id) })
  expect(prompts[0]?.text).toContain('Continue your work where you left off')
  expect(events).toContainEqual(expect.objectContaining({
    kind: 'prompt.sent', prompt: 'continue-after-limit', to: task.id,
  }))
})

it('records the slots the continuation prompt was rendered with', async () => {
  const pane = paneId('work:continue')
  const held: RunState = {
    ...state,
    runId: runId('run-continue'),
    running: [{ task, pane, since: instant(1) }],
  }
  const prompts: string[] = []
  const events: EventDraft[] = []
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => 2, replay: async () => held,
    append: async (draft) => { events.push(draft) },
    sendPrompt: async (_name, text) => { prompts.push(text) },
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }

  await dispatchStartTasks({ phase: 'dispatching', commands: [{ kind: 'continue', task: task.id, pane }], events: [] }, runtime)

  expect(held.grounded).toBeNull()
  const sent = events.find((event) => event.kind === 'prompt.sent')
  if (sent?.kind !== 'prompt.sent') throw new Error('prompt.sent was not recorded')
  expect(sent.slots).toEqual({ task: String(task.id), runId: 'run-continue' })
  expect(prompts).toEqual([render(promptFor('continue-after-limit'), sent.slots).body])
})

it('retires an accepted abandon and frees its lock, once', async () => {
  const pane = paneId('work:abandon')
  const lock = lockId('shared-checkout')
  let stateNow: RunState = {
    ...state,
    runId: runId('run-abandon'),
    running: [{ task, pane, since: instant(1) }],
    locks: [{ lock, by: task.id }],
  }
  const events: EventDraft[] = []
  const cleaned: string[] = []
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => 50, replay: async () => stateNow,
    append: async (draft) => {
      events.push(draft)
      stateNow = reduce(stateNow, { ...draft, id: eventId(`abandon-${String(events.length)}`) })
    },
    sendPrompt: async () => undefined, observePane: async () => ({ kind: 'closed' }),
    cleanupTask: async (name) => { cleaned.push(name) },
    supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
  }
  const decision: Decided = {
    phase: 'dispatching', events: [], commands: [{ kind: 'abandon', task: task.id, why: 'budget-exceeded' }],
  }

  await dispatchStartTasks(decision, runtime)

  expect(events.map((event) => event.kind)).toEqual(['task.abandoned', 'lock.released'])
  expect(events[0]).toMatchObject({
    kind: 'task.abandoned', task: task.id, why: 'budget-exceeded',
  })
  expect(events[1]).toMatchObject({ kind: 'lock.released', lock, task: task.id })
  expect(cleaned).toEqual([String(task.id)])
  expect(stateNow.running).toEqual([])
  expect(stateNow.locks).toEqual([])

  await dispatchStartTasks(decision, runtime)

  expect(events).toHaveLength(2)
  expect(cleaned).toHaveLength(1)
})

it('uses live spend for the prepaid ceiling without logging a finished measurement', async () => {
  const events: EventDraft[] = []
  const pane = paneId('w1:p2')
  const active = { ...state, running: [{ task, pane, since: instant(1) }] }
  const runtime: DaemonTaskRuntime = {
    adapters: {}, now: () => 10, replay: async () => active,
    append: async draft => { events.push(draft) }, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }), supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
    liveDollars: async (id, source) => id === task.id && source === pane ? dollars(5) : null,
  }
  await superviseObservedRow(task, 1, active, 'working', runtime, { row: 'normal', lane: 'prepaid' })
  expect(events).toContainEqual(expect.objectContaining({ kind: 'task.stuck', evidence: 'prepaid-row-ceiling' }))
  expect(events.some(event => event.kind === 'cost.measured')).toBe(false)
})
