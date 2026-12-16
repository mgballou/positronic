/** The daemon start boundary must share one provider-family slot across lanes. */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { expect, it } from 'vitest'

import type { Decided, Event } from '../../../../packages/deciding/src/index.js'
import type { IntegrationAdapter } from '../../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../../packages/locks/src/index.js'
import { QUEUE_FILE_SOURCE, absPath, dollars, instant, mins, queueView, ruleId, taskId } from '../../../../packages/deciding/src/index.js'
import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { boot } from '../../src/main.js'
import type { BootDependencies } from '../../src/main.js'
import { sharedCodexSolLanes } from '../../../../test/fixtures/provider-pool.js'
import { foldStartFailures } from '../../src/start-failures.js'
import { trustCodexCwds } from '../support/codex-trust.js'
import { promptFor, render } from '../../../../packages/deciding/src/prompt.js'
import { poolAdmissionConcurrency } from '../../../../packages/records/src/scheduler-policy.js'

type Session = Awaited<ReturnType<typeof boot>>

const FIXED_NOW = 1_800_000_000_000

function startDecision(...ids: string[]): Decided {
  return {
    phase: 'dispatching', events: [],
    commands: ids.map((id) => ({ kind: 'start-task' as const, task: taskId(id), pool: 'codex' })),
  }
}

// These tests boot sibling runs of one instance on several lanes at once to
// prove they share capacity. F34 lets only a controller's own sessions overlap
// (the weekly controller drains earlier windows beside the current one), so
// every boot here is marked `instanceClaim: 'shared'`.
async function familyFixture(
  adapter: IntegrationAdapter,
  options: {
    readonly observePane?: BootDependencies['observePane']
    readonly probeHarness?: BootDependencies['probeHarness']
    readonly sendPrompt?: BootDependencies['sendPrompt']
    readonly now?: () => number
    readonly concurrency?: number
    readonly solCap?: number
    readonly familyCaps?: Readonly<Record<string, number>>
  } = {},
) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-cap-race-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes = sharedCodexSolLanes.map((lane, index) => ({
    name: lane.name, at: index === 0 ? '23:00' : '22:00', until: '08:00', on: true,
    pool: lane.pool, familyCaps: options.familyCaps ?? { sol: options.solCap ?? 1 },
  }))
  await writeConfig(config)
  await trustCodexCwds(join(home, '.codex'), folder)
  const locks = machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const makeSession = (lane: 'night' | 'noon', run: string) => boot(
    ['--config', folder, '--lane', lane, '--run', run],
    { HOME: home, XDG_STATE_HOME: state },
    {
      ...(options.concurrency === undefined ? {} : { scheduled: {
        title: run, deadline: instant(FIXED_NOW + 86_400_000), concurrency: options.concurrency,
        claimLane: lane, poolCaps: { codex: options.concurrency },
      } }),
      locks, instanceClaim: 'shared', now: options.now ?? (() => FIXED_NOW), taskAdapters: { codex: adapter },
      sendPrompt: options.sendPrompt ?? (async () => undefined), hasTaskPane: async () => false,
      observePane: options.observePane ?? (async () => ({ kind: 'open', screen: 'working on the task' })),
      probeHarness: options.probeHarness ?? (async () => { throw new Error('synthetic Herdr remains unavailable') }),
    },
  )
  const appendTask = async (session: Session, id: string, model = 'sol@6.1') => session.log.append({
    kind: 'queue.edited', at: session.now,
    edit: { kind: 'add', task: {
      id: taskId(id), budget: dollars(1), minutes: mins(15), lock: null,
      cwd: absPath(folder), brief: `work in ${id}`,
      agent: { kind: 'codex' as const, model, pool: 'codex' },
    }, origin: { kind: 'human', via: 'cli' } },
    outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
  })
  return { scratch, state, config, folder, locks, makeSession, appendTask }
}

async function verifyFinishedRunCapacity(input: {
  readonly night: Session
  readonly noon: Session
  readonly makeSession: (lane: 'night' | 'noon', run: string) => Promise<Session>
  readonly appendTask: (session: Session, id: string) => Promise<unknown>
  readonly starts: string[]
  readonly closedPanes: Set<string>
}): Promise<void> {
  expect(input.starts).toHaveLength(1)
  const started = (await input.night.log.events()).find((event) => event.kind === 'task.started')
  expect(started?.kind).toBe('task.started')
  if (started?.kind !== 'task.started') throw new Error('night task did not start')
  input.closedPanes.add(String(started.pane))
  const afterClosedPane = await input.noon.nextDecision()
  expect(afterClosedPane.commands.some((command) => command.kind === 'start-task')).toBe(true)
  expect(await input.noon.dispatch(afterClosedPane)).toBe('dispatched')
  expect(input.starts).toHaveLength(2)

  await input.night.log.append({ kind: 'run.ended', outcome: 'finished', at: input.night.now, origin: { kind: 'schedule' }, causedBy: null })
  await input.noon.log.append({ kind: 'run.ended', outcome: 'finished', at: input.noon.now, origin: { kind: 'schedule' }, causedBy: null })
  await input.night.close()
  await input.noon.close()
  const fresh = await input.makeSession('night', 'fresh-run')
  try {
    await input.appendTask(fresh, 'fresh-sol')
    const decision = await fresh.nextDecision()
    expect(decision.commands.some((command) => command.kind === 'start-task')).toBe(true)
    expect(await fresh.dispatch(decision)).toBe('dispatched')
    expect(input.starts).toHaveLength(3)
  } finally {
    await fresh.close()
  }
}

async function verifyReservationDispatch(input: {
  readonly night: Session
  readonly noon: Session
  readonly locks: ReturnType<typeof machineLocks>
  readonly firstLaunchEntered: Promise<void>
  readonly releaseFirstLaunch: () => void
}): Promise<void> {
  const [nightDecision, noonDecision] = await Promise.all([input.night.nextDecision(), input.noon.nextDecision()])
  expect(nightDecision.commands.some((command) => command.kind === 'start-task')).toBe(true)
  expect(noonDecision.commands.some((command) => command.kind === 'start-task')).toBe(true)
  const held = await input.locks.acquire({ kind: 'resource', resource: 'daemon-admission-nova' }, { wait: 0 })
  expect(held.kind).toBe('held')
  expect(await input.night.dispatch(nightDecision)).toBe('deferred')
  if (held.kind === 'held') await held.lock.release()
  const retry = await input.night.nextDecision()
  expect(retry.commands.some((command) => command.kind === 'start-task')).toBe(true)
  const firstDispatch = input.night.dispatch(retry)
  await input.firstLaunchEntered
  const free = await input.locks.acquire({ kind: 'resource', resource: 'daemon-admission-nova' }, { wait: 0 })
  expect(free.kind).toBe('held')
  if (free.kind === 'held') await free.lock.release()
  expect(await input.noon.dispatch(noonDecision)).toBe('deferred')
  input.releaseFirstLaunch()
  expect(await firstDispatch).toBe('dispatched')
}

it('G: serializes two lane starts and enforces the shared Sol family cap through daemon dispatch', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-family-cap-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes = sharedCodexSolLanes.map((lane, index) => ({
    name: lane.name,
    at: index === 0 ? '23:00' : '22:00',
    until: '08:00',
    on: true,
    pool: lane.pool,
    familyCaps: lane.familyCaps,
  }))
  await writeConfig(config)
  await trustCodexCwds(join(home, '.codex'), folder)

  const starts: string[] = []
  const closedPanes = new Set<string>()
  let releaseFirstLaunch: () => void = () => undefined
  let enterFirstLaunch: () => void = () => undefined
  const firstLaunchEntered = new Promise<void>((resolve) => { enterFirstLaunch = resolve })
  const firstLaunchGate = new Promise<void>((resolve) => { releaseFirstLaunch = resolve })
  let blockFirstLaunch = true
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      if (blockFirstLaunch) {
        blockFirstLaunch = false
        enterFirstLaunch()
        await firstLaunchGate
      }
      return { runner: `fake:${request.name}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const locks = machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const env = { HOME: home, XDG_STATE_HOME: state }
  const makeSession = (lane: 'night' | 'noon', run: string) => boot(
    ['--config', folder, '--lane', lane, '--run', run],
    env,
    {
      locks, instanceClaim: 'shared',
      now: () => 1_800_000_000_000,
      taskAdapters: { claude: adapter, codex: adapter },
      sendPrompt: async () => undefined, hasTaskPane: async () => false,
      observePane: async (pane) => closedPanes.has(String(pane))
        ? ({ kind: 'closed' as const }) : ({ kind: 'open' as const, screen: 'working on the task' }),
    },
  )

  const night = await makeSession('night', 'night-run')
  const noon = await makeSession('noon', 'noon-run')
  try {
    const appendTask = async (session: Session, id: string) => session.log.append({
      kind: 'queue.edited', at: session.now,
      edit: { kind: 'add', task: {
      id: taskId(id), budget: dollars(1), minutes: mins(15), lock: null, cwd: absPath(folder), brief: `work in ${id}`,
      agent: { kind: 'codex' as const, model: 'sol@6.1', pool: 'codex' },
      }, origin: { kind: 'human', via: 'cli' } },
      outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
    })
    await appendTask(night, 'night-sol')
    await appendTask(noon, 'noon-sol')

    await verifyReservationDispatch({ night, noon, locks, firstLaunchEntered, releaseFirstLaunch })
    await verifyFinishedRunCapacity({ night, noon, makeSession, appendTask, starts, closedPanes })
  } finally {
    await night.close()
    await noon.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('keeps a successful start reservation visible when another lane already read the run log', async () => {
  const starts: string[] = []
  let pauseNightSol = false
  let enterNightSol: () => void = () => undefined
  let releaseNightSol: () => void = () => undefined
  const nightSolEntered = new Promise<void>((resolve) => { enterNightSol = resolve })
  const nightSolGate = new Promise<void>((resolve) => { releaseNightSol = resolve })
  let paneToPause = ''
  let pausePaneRead = false
  let enterPaneRead: () => void = () => undefined
  let releasePaneRead: () => void = () => undefined
  const paneReadEntered = new Promise<void>((resolve) => { enterPaneRead = resolve })
  const paneReadGate = new Promise<void>((resolve) => { releasePaneRead = resolve })
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      if (request.name === 'night-sol' && pauseNightSol) {
        pauseNightSol = false
        enterNightSol()
        await nightSolGate
      }
      return { runner: `fake:${request.name}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    familyCaps: { sol: 1, gpt: 2 },
    observePane: async (pane) => {
      if (pausePaneRead && String(pane) === paneToPause) {
        pausePaneRead = false
        enterPaneRead()
        await paneReadGate
      }
      return { kind: 'open', screen: 'working on the task' }
    },
  })
  const night = await fixture.makeSession('night', 'night-run')
  const noon = await fixture.makeSession('noon', 'noon-run')
  try {
    await fixture.appendTask(night, 'night-background', 'gpt-5')
    const background = await night.nextDecision()
    expect(await night.dispatch(background)).toBe('dispatched')
    const backgroundStart = (await night.log.events()).find((event) => event.kind === 'task.started')
    expect(backgroundStart?.kind).toBe('task.started')
    if (backgroundStart?.kind !== 'task.started') throw new Error('background pane did not start')
    paneToPause = String(backgroundStart.pane)
    await fixture.appendTask(night, 'night-sol')
    await fixture.appendTask(noon, 'noon-sol')
    const proposed = (id: string) => ({
      phase: 'dispatching' as const, events: [],
      commands: [{ kind: 'start-task' as const, task: taskId(id), pool: 'codex' }],
    })
    const [nightDecision, noonDecision] = await Promise.all([
      night.admit(proposed('night-sol')), noon.admit(proposed('noon-sol')),
    ])
    expect(nightDecision.commands.some((command) => command.kind === 'start-task')).toBe(true)
    expect(noonDecision.commands.some((command) => command.kind === 'start-task')).toBe(true)
    pauseNightSol = true
    const nightDispatch = night.dispatch(nightDecision)
    await nightSolEntered
    pausePaneRead = true
    const noonDispatch = noon.dispatch(noonDecision)
    await paneReadEntered
    releaseNightSol()
    expect(await nightDispatch).toBe('dispatched')
    releasePaneRead()
    expect(await noonDispatch).toBe('deferred')
    expect(starts).toEqual(['night-background', 'night-sol'])
  } finally {
    releaseNightSol()
    releasePaneRead()
    await Promise.all([night.close(), noon.close()])
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('defers a later start when another lane deletes its expired batch reservation', async () => {
  let now = FIXED_NOW
  let firstPane = ''
  let pauseFirstPane = true
  let enterFirstPane: () => void = () => undefined
  let releaseFirstPane: () => void = () => undefined
  const firstPaneEntered = new Promise<void>((resolve) => { enterFirstPane = resolve })
  const firstPaneGate = new Promise<void>((resolve) => { releaseFirstPane = resolve })
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      now += 121_000
      if (request.name === 'start-one') firstPane = `fake:${request.name}`
      return { runner: `fake:${request.name}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    solCap: 2,
    now: () => now,
    observePane: async (pane) => {
      if (pauseFirstPane && String(pane) === firstPane) {
        pauseFirstPane = false
        enterFirstPane()
        await firstPaneGate
      }
      return { kind: 'open', screen: 'working on the task' }
    },
  })
  const night = await fixture.makeSession('night', 'expiry-owner')
  const noon = await fixture.makeSession('noon', 'expiry-reader')
  try {
    await fixture.appendTask(night, 'start-one')
    await fixture.appendTask(night, 'start-two')
    const admitted = await night.admit(startDecision('start-one', 'start-two'))
    expect(admitted.commands.filter((command) => command.kind === 'start-task')).toHaveLength(2)
    const dispatch = night.dispatch(admitted)
    await firstPaneEntered
    const first = (await night.log.events()).find((event) => event.kind === 'task.started')
    expect(first?.kind).toBe('task.started')
    if (first?.kind !== 'task.started') throw new Error('first batch start did not record its pane')
    expect(String(first.pane)).toBe(firstPane)
    await noon.nextDecision()
    releaseFirstPane()
    expect(await dispatch).toBe('deferred')
    expect(starts).toEqual(['start-one'])
  } finally {
    releaseFirstPane()
    await Promise.all([night.close(), noon.close()])
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('enforces the default Claude, Codex and agy pool caps at daemon dispatch across lanes', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-pool-caps-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  const pools = [{ name: 'claude', cap: 2 }, { name: 'codex', cap: 2 }, { name: 'agy', cap: 1 }, { name: 'custom', cap: 6 }]
  // Leave scheduler-default pools absent so this fixture exercises the fallback policy.
  config.pools = { custom: { concurrency: 99, budget: { shape: 'seat' as const } } }
  const lanes = pools.flatMap(({ name, cap }) => Array.from({ length: name === 'custom' ? cap : cap + 1 }, (_, index) => ({
    name: `${name}-${index + 1}`,
    at: `${String(index + (name === 'claude' ? 1 : name === 'codex' ? 5 : name === 'agy' ? 9 : 12)).padStart(2, '0')}:00`,
    on: true,
    pool: name,
  })))
  config.lanes = lanes
  await writeConfig(config)
  await trustCodexCwds(join(home, '.codex'), folder)

  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) { starts.push(request.name ?? ''); return { runner: `fake:${request.name}` } },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const locks = machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const sessions = await Promise.all(lanes.map((lane, index) => boot(
    ['--config', folder, '--lane', lane.name, '--run', `pool-${index}`],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks, instanceClaim: 'shared',
      now: () => 1_800_000_000_000,
      taskAdapters: { claude: adapter, codex: adapter },
      sendPrompt: async () => undefined, hasTaskPane: async () => false,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
    },
  )))
  try {
    await Promise.all(sessions.map(async (session, index) => {
      const lane = lanes[index]!
      const pool = lane.pool!
      const taskName = `${pool}-task-${index}`
      await session.log.append({
        kind: 'queue.edited', at: session.now,
        edit: {
          kind: 'add',
          task: {
            id: taskId(taskName), budget: dollars(1), minutes: mins(15), lock: null,
            cwd: absPath(folder), brief: `work on ${pool}`,
            agent: { kind: 'codex', model: `${pool}-model`, pool },
          },
          origin: { kind: 'human', via: 'cli' },
        },
        outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
      })
    }))
    const proposals = sessions.map((_session, index) => ({
      phase: 'dispatching' as const,
      commands: [{ kind: 'start-task' as const, task: taskId(`${lanes[index]!.pool}-task-${index}`), pool: lanes[index]!.pool }],
      events: [],
    }))
    const decisions = await Promise.all(sessions.map((session, index) => session.admit(proposals[index]!)))
    expect(decisions.map((decision) => decision.commands.filter((command) => command.kind === 'start-task').length)).toEqual(lanes.map(() => 1))
    const outcomes = new Map<string, string[]>()
    for (const { name } of pools) {
      const indices = lanes.flatMap((lane, index) => lane.pool === name ? [index] : [])
      const results: string[] = []
      for (const index of indices) results.push(await sessions[index]!.dispatch(decisions[index]!))
      outcomes.set(name, results)
    }
    expect(starts.filter((name) => name.startsWith('claude-task-'))).toHaveLength(2)
    expect(starts.filter((name) => name.startsWith('codex-task-'))).toHaveLength(2)
    expect(starts.filter((name) => name.startsWith('agy-task-'))).toHaveLength(1)
    expect(starts.filter((name) => name.startsWith('custom-task-'))).toHaveLength(0)
    expect(outcomes.get('custom')?.every((result) => result === 'deferred')).toBe(true)
  } finally {
    await Promise.all(sessions.map((session) => session.close()))
    await rm(scratch, { recursive: true, force: true })
  }
})

it('lets an explicitly configured pool exceed its scheduler default unless a run override is present', () => {
  expect(poolAdmissionConcurrency(4, undefined, 2)).toBe(4)
  expect(poolAdmissionConcurrency(undefined, undefined, 2)).toBe(2)
  expect(poolAdmissionConcurrency(4, 2, 2)).toBe(2)
})

it('refreshes each queued start reservation when its own launch begins', async () => {
  let now = FIXED_NOW
  let secondExpiry: number | undefined
  let stateRoot = ''
  const adapter: IntegrationAdapter = {
    async start(request) {
      if (request.name === 'start-one') now += 121_000
      if (request.name === 'start-two') {
        const directory = join(stateRoot, 'positronic', 'nova', 'start-reservations')
        const files = await readdir(directory)
        for (const name of files) {
          const value = JSON.parse(await readFile(join(directory, name), 'utf8')) as { task: string; expiresAt: number }
          if (value.task === 'start-two') secondExpiry = value.expiresAt
        }
      }
      return { runner: `fake:${request.name}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const fixture = await familyFixture(adapter, { solCap: 2, now: () => now })
  stateRoot = fixture.state
  const session = await fixture.makeSession('night', 'expiry-run')
  try {
    await fixture.appendTask(session, 'start-one')
    await fixture.appendTask(session, 'start-two')
    const proposed = {
      phase: 'dispatching' as const,
      events: [],
      commands: ['start-one', 'start-two'].map((id) => ({ kind: 'start-task' as const, task: taskId(id), pool: 'codex' })),
    }
    const admitted = await session.admit(proposed)
    expect(admitted.commands.filter((command) => command.kind === 'start-task')).toHaveLength(2)
    expect(await session.dispatch(admitted)).toBe('dispatched')
    expect(secondExpiry).toBe(now + 120_000)
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('clears failed-start reservations and reservations owned by a dead daemon', async () => {
  const adapter: IntegrationAdapter = {
    async start(request) {
      if (request.name === 'failed-row') throw new Error('fake harness refused start')
      return { runner: `fake:${request.name}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const fixture = await familyFixture(adapter)
  const failed = await fixture.makeSession('night', 'failed-run')
  try {
    await fixture.appendTask(failed, 'failed-row')
    const decision = await failed.nextDecision()
    expect(await failed.dispatch(decision)).toBe('dispatched')
    const reservationDirectory = join(fixture.state, 'positronic', 'nova', 'start-reservations')
    expect(await readdir(reservationDirectory)).toEqual([])
  } finally {
    await failed.close()
  }

  const live = await fixture.makeSession('night', 'dead-owner-run')
  try {
    await fixture.appendTask(live, 'live-row')
    const reservationTask = 'abandoned-task'
    const file = createHash('sha256').update(`dead-owner-run\0${reservationTask}`).digest('hex') + '.json'
    const reservation = join(fixture.state, 'positronic', 'nova', 'start-reservations', file)
    await mkdir(join(fixture.state, 'positronic', 'nova', 'start-reservations'), { recursive: true })
    await writeFile(reservation, `${JSON.stringify({
      version: 1, run: 'dead-owner-run', task: reservationTask, poolChain: ['codex'], family: 'sol',
      pid: 2_147_483_647, expiresAt: FIXED_NOW + 120_000,
    })}\n`)
    const decision = await live.nextDecision()
    expect(await readFile(reservation, 'utf8').catch(() => null)).toBeNull()
    expect(await live.dispatch(decision)).toBe('dispatched')
  } finally {
    await live.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('defers admission and dispatch faults instead of letting them escape to the daemon loop', async () => {
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) { starts.push(request.name ?? ''); return { runner: `fake:${request.name}` } },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const fixture = await familyFixture(adapter)
  const session = await fixture.makeSession('night', 'injected-fault-run')
  const events = session.log.events.bind(session.log)
  const acquire = fixture.locks.acquire
  try {
    await fixture.appendTask(session, 'deferred-row')
    session.log.events = async () => { throw new Error('injected admission log read failure') }
    expect((await session.nextDecision()).commands).toEqual([])
    expect((await session.admit(startDecision('deferred-row'))).commands).toEqual([])
    session.log.events = events

    fixture.locks.acquire = async () => { throw Object.assign(new Error('injected admission lock failure'), { code: 'ECONNRESET' }) }
    expect(await session.dispatch(startDecision('deferred-row'))).toBe('deferred')
    expect(starts).toEqual([])
    expect(session.state.fault).toBeNull()
    expect(await session.log.events()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'daemon.fault_observed', operation: 'admission decision', message: 'injected admission log read failure' }),
      expect.objectContaining({ kind: 'daemon.fault_observed', operation: 'task dispatch', code: 'ECONNRESET', message: 'injected admission lock failure' }),
    ]))
  } finally {
    session.log.events = events
    fixture.locks.acquire = acquire
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('reports and skips a malformed sibling log without placing the run in degraded state', async () => {
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) { starts.push(request.name ?? ''); return { runner: `fake:${request.name}` } },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter)
  const session = await fixture.makeSession('night', 'malformed-reader-run')
  const siblingLog = join(fixture.state, 'positronic', fixture.config.name, 'runs', 'old-run', 'log.jsonl')
  try {
    await fixture.appendTask(session, 'after-malformed')
    await mkdir(dirname(siblingLog), { recursive: true })
    await writeFile(siblingLog, '{torn old event}\n')
    const decision = await session.nextDecision()
    expect(decision.commands.some((command) => command.kind === 'start-task')).toBe(true)
    expect(session.state.fault).toBeNull()
    const events = await session.log.events()
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'daemon.fault_observed', operation: 'sibling log read',
      message: 'Skipped malformed event in sibling run old-run at line 1',
    }))
    expect(await session.dispatch(decision)).toBe('dispatched')
    expect(starts).toEqual(['after-malformed'])
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('raises a standing harness fault on permanent Herdr refusal and leaves all queued rows pending', async () => {
  let now = FIXED_NOW
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      throw Object.assign(new Error('connect ECONNREFUSED /tmp/herdr.sock'), { code: 'ECONNREFUSED' })
    },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter, { now: () => now })
  const session = await fixture.makeSession('night', 'herdr-down-run')
  try {
    for (const id of ['row-a', 'row-b', 'row-c']) await fixture.appendTask(session, id)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const decision = await session.nextDecision()
      expect(decision.commands.filter((command) => command.kind === 'start-task').map((command) => command.task))
        .toContain(taskId('row-a'))
      expect(await session.dispatch(decision)).toBe('dispatched')
      now += 5_001
    }

    expect(starts).toEqual(['row-a', 'row-a', 'row-a'])
    expect(session.state.fault).toMatchObject({ fault: { kind: 'harness-unreachable', detail: expect.stringContaining('ECONNREFUSED') } })
    expect(session.state.started).toEqual([])
    expect(session.state.abandoned).toEqual([])
    expect(queueView(session.state).map((row) => [row.task.id, row.kind])).toEqual([
      [taskId('row-a'), 'pending'], [taskId('row-b'), 'pending'], [taskId('row-c'), 'pending'],
    ])
    expect((await session.log.events()).filter((event) => event.kind === 'task.start_failed')).toEqual([])
    expect((await session.nextDecision()).commands.filter((command) => command.kind === 'start-task')).toEqual([])
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('clears the start circuit breaker when Herdr recovers and starts both queued rows', async () => {
  let now = FIXED_NOW
  let refusals = 3
  let probes = 0
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      if (refusals > 0) {
        refusals -= 1
        throw Object.assign(new Error('connect ECONNREFUSED /tmp/herdr.sock'), { code: 'ECONNREFUSED' })
      }
      return { runner: `fake:${request.name}` }
    },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    solCap: 3,
    now: () => now,
    observePane: async () => ({ kind: 'closed' }),
    probeHarness: async () => {
      probes += 1
      if (probes === 1) throw Object.assign(new Error('Herdr socket still refused the probe'), { code: 'ECONNREFUSED' })
    },
  })
  const session = await fixture.makeSession('night', 'herdr-recovery-run')
  try {
    await fixture.appendTask(session, 'row-a')
    await fixture.appendTask(session, 'row-b')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const decision = await session.nextDecision()
      expect(decision.commands.some((command) => command.kind === 'start-task' && command.task === taskId('row-a'))).toBe(true)
      expect(await session.dispatch(decision)).toBe('dispatched')
      now += 5_001
    }
    expect(starts).toEqual(['row-a', 'row-a', 'row-a'])
    expect(session.state.fault?.fault.kind).toBe('harness-unreachable')
    expect(queueView(session.state).map((row) => row.kind)).toEqual(['pending', 'pending'])
    const blocked = await session.nextDecision()
    expect(blocked.commands.filter((command) => command.kind === 'start-task')).toEqual([])
    expect(session.state.phase).toBe('degraded')
    await session.log.append({
      kind: 'phase.entered', at: instant(now), from: 'degraded', phase: 'escalating',
      origin: { kind: 'core', rule: ruleId('daemon-start-and-supervise') }, causedBy: null,
    })

    now += 10_001
    const decision = await session.nextDecision()
    expect(probes).toBe(2)
    expect(decision.commands.some((command) => command.kind === 'start-task' && command.task === taskId('row-a'))).toBe(true)
    expect(session.state.fault).toBeNull()
    expect(session.state.escalation).toBeNull()
    expect((await session.log.events()).some((event) => event.kind === 'fault.cleared' &&
      event.why === 'Herdr answered the periodic start-failure probe')).toBe(true)
    expect(await session.dispatch(decision)).toBe('dispatched')

    const next = await session.nextDecision()
    expect(next.commands.some((command) => command.kind === 'start-task' && command.task === taskId('row-b'))).toBe(true)
    expect(await session.dispatch(next)).toBe('dispatched')
    expect(starts).toEqual(['row-a', 'row-a', 'row-a', 'row-a', 'row-b'])
    expect(queueView(session.state).map((row) => [row.task.id, row.kind])).toEqual([
      [taskId('row-a'), 'resolved'], [taskId('row-b'), 'resolved'],
    ])
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('keeps a row start history across other rows starting at concurrency five', async () => {
  let now = FIXED_NOW
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      const name = request.name ?? ''
      starts.push(name)
      if (name === 'row-a') throw Object.assign(new Error('disk write failed'), { code: 'EIO' })
      return { runner: `fake:${name}` }
    },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    concurrency: 5,
    solCap: 5,
    now: () => now,
    observePane: async () => ({ kind: 'closed' }),
  })
  const session = await fixture.makeSession('night', 'per-row-start-history-run')
  try {
    for (const id of ['row-a', 'row-b', 'row-c', 'row-d', 'row-e']) await fixture.appendTask(session, id)
    for (let tick = 0; tick < 8; tick += 1) {
      const decision = await session.nextDecision()
      await session.dispatch(decision)
      if ((await session.log.events()).some((event) => event.kind === 'task.start_failed' && event.task === taskId('row-a'))) break
      now += 5_001
    }
    const events = await session.log.events()
    const rowAttempts = events.filter((event): event is Extract<Event, { readonly kind: 'task.starting' }> =>
      event.kind === 'task.starting' && event.task === taskId('row-a'))
    expect(starts.filter((name) => name === 'row-a')).toHaveLength(3)
    expect(rowAttempts.map((event) => event.attempt)).toEqual([1, 2, 3])
    expect(events).toContainEqual(expect.objectContaining({ kind: 'task.start_failed', task: taskId('row-a'), attempts: 3 }))
    expect(queueView(session.state).find((row) => row.task.id === taskId('row-a'))?.kind).toBe('resolved')
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('resets the abandoned-row breaker streak after successful rows interleave', async () => {
  let now = FIXED_NOW
  const starts: string[] = []
  const failingRows = new Set(['row-a', 'row-c', 'row-e'])
  const adapter: IntegrationAdapter = {
    async start(request) {
      const name = request.name ?? ''
      starts.push(name)
      if (failingRows.has(name)) throw Object.assign(new Error(`${name} disk write failed`), { code: 'EIO' })
      return { runner: `fake:${name}` }
    },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    concurrency: 5,
    solCap: 5,
    now: () => now,
    observePane: async () => ({ kind: 'closed' }),
  })
  const session = await fixture.makeSession('night', 'interleaved-abandonments-run')
  try {
    const failRow = async (id: string) => {
      await fixture.appendTask(session, id)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const decision = await session.nextDecision()
        expect(decision.commands.some((command) => command.kind === 'start-task' && command.task === taskId(id))).toBe(true)
        await session.dispatch(decision)
        now += 5_001
      }
    }
    const startRow = async (id: string) => {
      await fixture.appendTask(session, id)
      const decision = await session.nextDecision()
      await session.dispatch(decision)
    }

    await failRow('row-a')
    await startRow('row-b')
    await failRow('row-c')
    await startRow('row-d')
    await failRow('row-e')

    const events = await session.log.events()
    expect(starts).toEqual(['row-a', 'row-a', 'row-a', 'row-b', 'row-c', 'row-c', 'row-c', 'row-d', 'row-e', 'row-e', 'row-e'])
    expect(events.filter((event) => event.kind === 'task.start_failed')
      .map((event) => [event.task, event.attempts])).toEqual([
      [taskId('row-a'), 3], [taskId('row-c'), 3], [taskId('row-e'), 3],
    ])
    expect(session.state.fault).toBeNull()
    expect(session.state.abandoned.map((row) => row.task)).toEqual(expect.arrayContaining([
      taskId('row-a'), taskId('row-c'), taskId('row-e'),
    ]))
    expect(queueView(session.state).find((row) => row.task.id === taskId('row-e')))
      .toMatchObject({ kind: 'resolved', completion: { kind: 'abandoned', why: 'start-failed' } })
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('wakes the desk on the third EIO abandonment and clears the streak on a later good start', async () => {
  let now = FIXED_NOW
  const prompted: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      if (request.name !== 'row-good') throw Object.assign(new Error('disk write failed'), { code: 'EIO' })
      return { runner: 'fake:row-good' }
    },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    solCap: 5,
    now: () => now,
    sendPrompt: async (_name, body) => { prompted.push(body) },
  })
  const session = await fixture.makeSession('night', 'streak-fault-wake-run')
  try {
    for (const id of ['row-a', 'row-c', 'row-e']) {
      await fixture.appendTask(session, id)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await session.dispatch(await session.nextDecision())
        now += 5_001
      }
    }
    let events = await session.log.events()
    expect(events).toContainEqual(expect.objectContaining({ kind: 'fault.escalated', prompt: 'recover-unknown-state' }))
    expect(events).toContainEqual(expect.objectContaining({ kind: 'prompt.sent', prompt: 'recover-unknown-state' }))
    expect(prompted).toHaveLength(1)
    expect(prompted[0]).toContain('Three task rows in a row failed to start')
    const sent = events.find((event) => event.kind === 'prompt.sent' && event.prompt === 'recover-unknown-state')
    if (sent?.kind !== 'prompt.sent') throw new Error('recover-unknown-state prompt.sent was not recorded')
    expect(prompted[0]).toBe(render(promptFor('recover-unknown-state'), sent.slots).body)
    expect(session.state.fault).toBeNull()
    expect(foldStartFailures(events).streakFault).toBe(true)

    await fixture.appendTask(session, 'row-d')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await session.dispatch(await session.nextDecision())
      now += 5_001
    }
    events = await session.log.events()
    expect(events.filter((event) => event.kind === 'fault.escalated' && event.prompt === 'recover-unknown-state')).toHaveLength(1)
    expect(prompted).toHaveLength(1)

    await fixture.appendTask(session, 'row-good')
    await session.dispatch(await session.nextDecision())
    events = await session.log.events()
    expect(events).toContainEqual(expect.objectContaining({ kind: 'task.started', task: taskId('row-good') }))
    expect(foldStartFailures(events)).toMatchObject({ abandonedStreak: 0, streakFault: false })
    expect(session.state.escalation).toBeNull()
    expect(session.state.phase).toBe('dispatching')

    for (const id of ['row-h', 'row-i', 'row-j']) {
      await fixture.appendTask(session, id)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await session.dispatch(startDecision(id))
        now += 5_001
      }
    }
    events = await session.log.events()
    expect(events.filter((event) => event.kind === 'task.start_failed').map((event) => String(event.task))).toEqual(
      expect.arrayContaining(['row-h', 'row-i', 'row-j']),
    )
    expect(events.filter((event) => event.kind === 'fault.escalated' && event.prompt === 'recover-unknown-state')).toHaveLength(2)
    expect(prompted.filter((body) => body.includes('Three task rows in a row failed to start'))).toHaveLength(2)
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('backs off failed Herdr probes exponentially up to one minute', async () => {
  let now = FIXED_NOW
  let refusals = 3
  const probeTimes: number[] = []
  const adapter: IntegrationAdapter = {
    async start() {
      if (refusals > 0) {
        refusals -= 1
        throw Object.assign(new Error('connect ECONNREFUSED /tmp/herdr.sock'), { code: 'ECONNREFUSED' })
      }
      return { runner: 'unexpected' }
    },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const fixture = await familyFixture(adapter, {
    now: () => now,
    probeHarness: async () => {
      probeTimes.push(now)
      throw Object.assign(new Error('Herdr remains unavailable'), { code: 'ECONNREFUSED' })
    },
  })
  let session = await fixture.makeSession('night', 'herdr-probe-backoff-run')
  try {
    await fixture.appendTask(session, 'row-a')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const decision = await session.nextDecision()
      await session.dispatch(decision)
      now += 5_001
    }
    await session.nextDecision()
    expect(probeTimes).toHaveLength(1)
    const firstProbeAt = probeTimes[0]!
    await session.close()
    session = await fixture.makeSession('night', 'herdr-probe-backoff-run')
    now = firstProbeAt + 5_000
    await session.nextDecision()
    expect(probeTimes).toHaveLength(1)
    now = firstProbeAt + 10_000
    await session.nextDecision()
    expect(probeTimes).toHaveLength(2)
    expect(probeTimes[1]! - firstProbeAt).toBeGreaterThanOrEqual(10_000)
    for (const delay of [20_000, 40_000, 60_000]) {
      const previous = probeTimes.at(-1)!
      while (probeTimes.length === 1 || probeTimes.at(-1) === previous) {
        now += 5_001
        await session.nextDecision()
      }
      const elapsed = probeTimes.at(-1)! - previous
      expect(elapsed).toBeGreaterThanOrEqual(delay)
      expect(elapsed).toBeLessThan(delay + 5_001)
    }
    expect(probeTimes.slice(1).map((at, index) => at - probeTimes[index]!)).toEqual([10_000, 20_004, 40_008, 60_012])
  } finally {
    await session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})
