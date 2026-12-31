/**
 * **FM-LN-05: a run never ends, stays open after its last row, or repeats a
 * refused step.**
 *
 * 26 August: 16,750 refusals over 5 hours, and no recap. 3 October: a stuck
 * noon lane. The catalog's test: finish every row early and expect the run to
 * end; feed a refused step and expect one refusal, not one per tick.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { InstallConfig } from '../../apps/cli/src/install-config.js'
import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { boot, outcomeOfEndedRun } from '../../apps/daemon/src/main.js'
import { machineLocks } from '../../packages/locks/src/index.js'

import { decide } from '../../packages/deciding/src/decide.js'
import type { Event, EventDraft, RunSeed, RunState } from '../../packages/deciding/src/event.js'
import { EMPTY_RUN_STATE, replay } from '../../packages/deciding/src/event.js'
import type { PoolBudgetReading } from '../../packages/deciding/src/pool-budget.js'
import {
  agentName,
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  spentShare,
  taskId,
  zone,
} from '../../packages/deciding/src/primitives.js'
import type { Origin, Task } from '../../packages/deciding/src/queue.js'
import { reduce } from '../../packages/deciding/src/reduce.js'
import type { WindowReading } from '../../packages/deciding/src/window.js'

const NOW = instant(Date.UTC(2026, 7, 26, 5, 0))
const ORIGIN: Origin = { kind: 'core', rule: ruleId('fm-ln-05') }

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const reading = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('5:00am'),
  readAt: NOW,
  source: paneId('wN:p1'),
  paneState: 'working',
})

const row = (id: string, budget = 2, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(budget),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
  ...over,
})

let seq = 0
const stamped = (draft: EventDraft): Event => {
  seq += 1
  return { ...draft, id: eventId(String(seq).padStart(12, '0')) }
}

/** Fold a tick's events into the state, as the daemon does before the next one. */
const folded = (state: RunState, drafts: readonly EventDraft[]): RunState =>
  drafts.reduce((s, d) => reduce(s, stamped(d)), state)

/** Each tick's phase becomes the next tick's, until the run reports. */
const walk = (from: RunState, ticks: number): readonly string[] => {
  const phases: string[] = []
  let state = from
  for (let i = 0; i < ticks; i += 1) {
    const out = decide(state, NOW)
    phases.push(out.phase)
    if (out.phase === 'reporting') break
    state = { ...state, phase: out.phase }
  }
  return phases
}

describe('FM-LN-05: a run whose rows are all done ends', () => {
  const done = (id: string) => ({ task: taskId(id), outcome: 'done', next: null, seenAt: NOW })
  const finished: RunState = {
    ...EMPTY_RUN_STATE(SEED),
    phase: 'settling',
    readings: [reading(20)],
    owed: [taskId('a'), taskId('b')],
    started: [taskId('a'), taskId('b')],
    sentinels: [done('a'), done('b')] as never,
  }

  it('reports the tick every owed row has settled, with time left', () => {
    expect(walk(finished, 5)).toEqual(['reporting'])
  })

  it('(control) does not report while an owed row has never run', () => {
    const short = { ...finished, queue: [row('c')], owed: [...finished.owed, taskId('c')] }
    expect(walk(short, 5)).not.toContain('reporting')
  })
})

describe('FM-LN-05: a lane whose ending pool is spent closes', () => {
  const metered = { shape: 'window', ceilingPct: 95 } as const
  const win = (p: number): PoolBudgetReading => ({ shape: 'window', percent: spentShare(p) })
  const noon = (claudeSpent: number): RunState => ({
    ...EMPTY_RUN_STATE({
      ...SEED,
      taskKind: 'claude',
      taskAgents: { default: {}, byClass: { probe: { model: 'claude-haiku-4-5', pool: 'claude' } } },
      pools: { claude: { concurrency: 3, budget: metered } },
      endsWith: 'claude',
    }),
    phase: 'dispatching',
    readings: [reading(20)],
    poolReadings: { claude: win(claudeSpent) },
    queue: ['a', 'b', 'c'].map((id) => row(`left-${id}`, 2, { class: 'probe' })),
  })

  it('leaves dispatching and reports, rather than refuse its rows every tick', () => {
    expect(walk(noon(96), 5)).toEqual(['settling', 'reporting'])
  })

  it('(control) keeps dispatching while the line has room', () => {
    expect(decide(noon(20), NOW).phase).toBe('dispatching')
  })
})

describe('FM-LN-05: a refused step is said once, not once per tick', () => {
  const standing: RunState = {
    ...EMPTY_RUN_STATE(SEED),
    phase: 'dispatching',
    startedAt: instant(NOW - 3_600_000),
    readings: [reading(80)],
    queue: [row('too-big', 8.5)],
  }
  const said = (drafts: readonly EventDraft[]) =>
    drafts.filter((e) => e.kind === 'run.nothing_fits')

  it('says a standstill on the tick it finds it, and nothing on the next', () => {
    const first = decide(standing, NOW)
    expect(said(first.events)).toHaveLength(1)

    const landed = folded(folded(standing, first.events), [
      {
        at: NOW,
        kind: 'prompt.sent',
        prompt: 'nothing-fits',
        to: agentName('the-assistant'),
        slots: {},
        origin: ORIGIN,
        causedBy: null,
      },
    ])
    const next = decide(landed, instant(NOW + 15_000))
    expect(next.events).toEqual([])
    expect(next.commands).toEqual([])
  })

  const caused = { at: NOW, origin: ORIGIN, causedBy: null }
  const loaded = stamped({ ...caused, kind: 'queue.loaded', tasks: [row('a')] })

  it('remembers a refused queue edit once, however often the file proposes it', () => {
    const ignored = stamped({
      ...caused,
      kind: 'queue.editIgnored',
      edit: { kind: 'drop', task: taskId('a'), why: 'twice', origin: ORIGIN },
      why: 'already-resolved',
    })
    expect(replay([loaded, ignored, ignored, ignored], EMPTY_RUN_STATE(SEED)).ignoredEdits).toHaveLength(1)
  })

  it('remembers a refused queue row once, however often the file holds it', () => {
    const refused = stamped({ ...caused, kind: 'queue.rowRefused', row: 'bad row', why: 'no lane' })
    expect(replay([loaded, refused, refused, refused], EMPTY_RUN_STATE(SEED)).refusedRows).toHaveLength(1)
  })
})

describe('FM-LN-05: the daemon loop writes `run.ended` when the run reaches Idle', () => {
  let state = ''
  beforeEach(async () => {
    state = await mkdtemp(join(tmpdir(), 'positronic-fm-ln-05-'))
  })
  afterEach(async () => {
    await rm(state, { recursive: true, force: true })
  })

  /** A real daemon session on a night run that is armed with nothing in its queue. */
  const armedDaemon = async () => {
    const home = join(state, 'home')
    const folder = join(state, 'instance')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    const session = await boot(
      ['--config', folder, '--lane', 'night', '--run', 'night-run'],
      { HOME: home, XDG_STATE_HOME: state },
      { locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }), sendPrompt: async () => {} },
    )
    const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
    const started = await session.log.append({
      kind: 'run.started', at: session.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
    })
    await session.log.append({
      kind: 'phase.entered', at: session.now, origin: { kind: 'schedule' }, causedBy: started.id, phase: 'armed', from: 'idle',
    })
    return session
  }

  it('writes `run.ended` with outcome `finished` once the queue drains, and only once', async () => {
    const session = await armedDaemon()
    try {
      expect((await session.nextDecision()).phase).toBe('reporting')
      await session.dispatch(await session.nextDecision())
      expect((await session.nextDecision()).phase).toBe('idle')
      await session.nextDecision()

      const events = await session.log.events()
      const published = events.findIndex(event => event.kind === 'recap.published')
      expect(published).toBeGreaterThanOrEqual(0)
      expect(events.findIndex(event => event.kind === 'run.ended')).toBeGreaterThan(published)
      const ended = events.filter((event) => event.kind === 'run.ended')
      expect(ended).toHaveLength(1)
      expect(ended[0]).toMatchObject({ kind: 'run.ended', outcome: 'finished' })
      // The log reads as the run having ended, which is what a restart looks for.
      const lastClaim = events.findLastIndex((event) => event.kind === 'run.claimed')
      expect(events.findLastIndex((event) => event.kind === 'run.ended')).toBeGreaterThan(lastClaim)
    } finally {
      await session.close()
    }
  })

  it('(control) writes no `run.ended` while the run still waits for work', async () => {
    const session = await armedDaemon()
    try {
      await session.log.append({
        kind: 'queue.loaded', tasks: [row('left-over')], at: session.now, origin: { kind: 'schedule' }, causedBy: null,
      })
      const decision = await session.nextDecision()
      expect(decision.phase).not.toBe('idle')
      expect((await session.log.events()).some((event) => event.kind === 'run.ended')).toBe(false)
    } finally {
      await session.close()
    }
  })

  it('reads a spent `endsWith` pool as `lane-ended`', () => {
    const spent: RunState = {
      ...EMPTY_RUN_STATE({
        ...SEED,
        taskKind: 'claude',
        pools: { claude: { concurrency: 3, budget: { shape: 'window', ceilingPct: 95 } } },
        endsWith: 'claude',
      }),
      phase: 'reporting',
      readings: [reading(20)],
      poolReadings: { claude: { shape: 'window', percent: spentShare(96) } },
    }
    expect(outcomeOfEndedRun(spent, NOW)).toBe('lane-ended')
    expect(outcomeOfEndedRun({ ...spent, poolReadings: { claude: { shape: 'window', percent: spentShare(20) } } }, NOW)).toBe('finished')
  })
})

let root = ''
let clock = 0
let spent = 0
let starts: string[] = []

const queuedRow = (folder: string, id: string): Task => row(id, 1, { cwd: folder, agent: { kind: 'claude', pool: 'other' } } as Partial<Task>)

/** A lane on two pools: its rows go to `other`, a seat, and `codex` has a line of 95%. */
const laneDaemon = async (
  endsWith?: string,
  rows: readonly string[] = ['left-over'],
  options: { pools?: InstallConfig['pools']; taskAgents?: InstallConfig['taskAgents']; configuredReader?: boolean; resume?: boolean } = {},
) => {
  const home = join(root, 'home')
  const folder = join(root, 'instance')
  await mkdir(home, { recursive: true })
  await mkdir(folder, { recursive: true })
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.pools = options.pools ?? {
    codex: { concurrency: 1, budget: { shape: 'window', ceilingPct: 95, pace: 'none' } },
    other: { concurrency: 1, budget: { shape: 'seat' } },
  } as never
  if (options.taskAgents !== undefined) config.taskAgents = options.taskAgents
  config.lanes.push({ name: 'noon', at: '12:00', on: true, ...(endsWith === undefined ? {} : { endsWith }) })
  await writeConfig(config)
  const session = await boot(['--config', folder, '--lane', 'noon', '--run', 'noon-run'], { HOME: home, XDG_STATE_HOME: root }, {
    locks: machineLocks({ instance: config.name, root: join(root, 'positronic', 'machine', 'locks') }),
    now: () => clock,
    ...(options.configuredReader ? {} : { readPoolBudget: async (pool, at) => pool === 'other' ? { kind: 'not-required' } : { kind: 'reading', percent: spent, readAt: at } }),
    taskAdapters: { claude: {
      start: async (request: { readonly name?: string }) => { starts.push(request.name ?? ''); return { runner: `fake:${request.name ?? ''}` } },
      readiness: () => ({ kind: 'ready' }),
    } as never },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', text: 'Working.' }) as never,
    hasTaskPane: async () => true,
    herdrRun: () => '{"result":{}}',
    pullRequests: async () => [],
  })
  if (!options.resume) await session.log.append({
    kind: 'queue.loaded', tasks: rows.map((id) => queuedRow(folder, id)), at: session.now, origin: { kind: 'schedule' }, causedBy: null,
  })
  return session
}

/** The daemon's poll loop in its own order, a minute apart, until the run ends or `ticks` run out. */
const pollLane = async (session: Awaited<ReturnType<typeof laneDaemon>>, ticks: number, each: (phase: string) => void = () => undefined) => {
  const phases: string[] = []
  for (let tick = 0; tick < ticks && phases.at(-1) !== 'idle'; tick += 1) {
    await session.readInputs()
    await session.observeTasks()
    const decision = await session.nextDecision()
    await session.dispatch(decision)
    phases.push(decision.phase)
    each(decision.phase)
    clock += 60_000
  }
  return phases
}
const ended = async (session: Awaited<ReturnType<typeof laneDaemon>>) =>
  (await session.log.events()).flatMap((event) => event.kind === 'run.ended' ? [event.outcome] : [])
const poolReads = async (session: Awaited<ReturnType<typeof laneDaemon>>) =>
  (await session.log.events()).filter((event) => event.kind === 'pool.budget_read').length

/** Each case gets its own state folder, a pool past its line and no starts. */
const freshLane = () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-fm-ln-05-end-'))
    clock = Date.now()
    spent = 96
    starts = []
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })
}

/**
 * **The lane's own `endsWith`, from the config file to `run.ended`.** The cases above hand the
 * core a seed and a reading. Here the config names the pool, `boot` seeds the run, and the
 * daemon reads the pool and logs what it read; a missing link in that chain leaves the run open.
 */
describe('FM-LN-05: a lane whose config names an ending pool ends `lane-ended` through the daemon', () => {
  freshLane()

  it('starts nothing on any pool once the line is spent, reports, and writes one `lane-ended`', async () => {
    const session = await laneDaemon('codex')
    try {
      expect(await pollLane(session, 30)).toContain('reporting')
      expect(await ended(session)).toEqual(['lane-ended'])
      expect(starts).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('lets a running row finish when the line is reached beside it, starts no other, then ends', async () => {
    spent = 20
    const session = await laneDaemon('codex', ['first', 'second'])
    try {
      await pollLane(session, 3)
      expect(starts).toEqual(['first'])
      spent = 96
      await pollLane(session, 5)
      expect(await ended(session)).toEqual([])
      await session.log.append({ kind: 'sentinel.seen', task: taskId('first'), seenAt: instant(clock), outcome: 'done', next: null, at: instant(clock) } as never)
      await pollLane(session, 30)
      expect(starts).toEqual(['first'])
      expect(await ended(session)).toEqual(['lane-ended'])
    } finally {
      await session.close()
    }
  })

})

describe('FM-LN-05: a recorded crossing holds through dispatch, drain and recap', () => {
  freshLane()

  it.each(['reset', 'expiry after restart'] as const)('keeps dispatch closed while draining after %s', async (change) => {
    spent = 20
    let session = await laneDaemon('codex', ['first', 'second'])
    try {
      await pollLane(session, 3)
      expect(starts).toEqual(['first'])
      spent = 96
      await pollLane(session, 5)
      expect(await ended(session)).toEqual([])
      if (change === 'expiry after restart') {
        await session.log.append({
          kind: 'pool.budget_read', pool: 'codex', at: instant(clock),
          reading: { shape: 'window', percent: spentShare(2) },
        })
        await session.close()
        clock += 20 * 60_000
        session = await laneDaemon('codex', [], { resume: true })
      }
      spent = 2
      await session.log.append({ kind: 'sentinel.seen', task: taskId('first'), seenAt: instant(clock), outcome: 'done', next: null, at: instant(clock) } as never)
      await pollLane(session, 30)
      expect(starts).toEqual(['first'])
      expect(await ended(session)).toEqual(['lane-ended'])
    } finally {
      await session.close()
    }
  })

  it('defers a proposed start when a budget reading closes the lane before dispatch', async () => {
    spent = 20
    const session = await laneDaemon('codex')
    try {
      await session.readInputs()
      await session.observeTasks()
      const decision = await session.nextDecision()
      expect(decision.commands).toContainEqual(expect.objectContaining({ kind: 'start-task' }))
      await session.log.append({
        kind: 'pool.budget_read', pool: 'codex', at: instant(clock),
        reading: { shape: 'window', percent: spentShare(96) },
      })
      await session.dispatch(decision)
      expect(starts).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('still says `lane-ended` when the pool resets while the run waits on its recap', async () => {
    const session = await laneDaemon('codex')
    try {
      await pollLane(session, 30, (phase) => { if (phase === 'reporting') spent = 2 })
      expect(await ended(session)).toEqual(['lane-ended'])
    } finally {
      await session.close()
    }
  })

  it('still says `lane-ended` when the recap outlasts the age of the figure that closed the lane', async () => {
    const session = await laneDaemon('codex')
    let slept = false
    try {
      await pollLane(session, 30, (phase) => {
        if (phase !== 'reporting' || slept) return
        slept = true
        clock += 20 * 60_000
      })
      expect(slept).toBe(true)
      expect(await ended(session)).toEqual(['lane-ended'])
    } finally {
      await session.close()
    }
  })
})

describe('FM-LN-05: a lane ends on its own line and on no other', () => {
  freshLane()
  // The reader runs on the ordinary cadence whether or not the lane names it as an ending pool.
  const pools: NonNullable<InstallConfig['pools']> = {
    paid: { concurrency: 1, budget: { shape: 'window', ceilingPct: 95, pace: 'none', reader: { command: ['read-usage'] } } },
    other: { concurrency: 1, budget: { shape: 'seat' } },
  }

  it('(control) starts the row while the ending pool has room, and logs a figure that does not move rarely', async () => {
    spent = 20
    const session = await laneDaemon('paid', ['left-over'], { pools })
    try {
      await pollLane(session, 10)
      expect(starts).toEqual(['left-over'])
      expect(await ended(session)).toEqual([])
      expect(await poolReads(session)).toBe(2)
    } finally {
      await session.close()
    }
  })

  it('(control) a lane without an ending pool records the spent figure and keeps running', async () => {
    const session = await laneDaemon(undefined, ['left-over'], { pools })
    try {
      await pollLane(session, 10)
      expect(starts).toEqual(['left-over'])
      expect(await ended(session)).toEqual([])
      const reads = (await session.log.events()).filter(event => event.kind === 'pool.budget_read')
      expect(reads).toHaveLength(2)
      for (const { pool, reading } of reads) {
        expect(pool).toBe('paid')
        expect(reading).toMatchObject({ configuredReader: true, percent: 96 })
      }
    } finally {
      await session.close()
    }
  })

  const windowBudget = { shape: 'window', ceilingPct: 95 } as const
  const paid = { concurrency: 1, budget: windowBudget }
  const poolCases: {
    label: string
    pools: NonNullable<InstallConfig['pools']>
    taskAgents?: InstallConfig['taskAgents']
    readable: boolean
  }[] = [
    { label: 'command reader', pools: { paid: { ...paid, budget: { ...windowBudget, reader: { command: ['read-usage'] } } } }, readable: true },
    { label: 'mapped Codex', pools: { paid }, taskAgents: { default: { kind: 'codex', pool: 'paid' }, byClass: {} }, readable: true },
    { label: 'mapped Claude', pools: { paid }, taskAgents: { default: { kind: 'claude', pool: 'paid' }, byClass: {} }, readable: true },
    { label: 'mapped runner without a reader', pools: { paid }, taskAgents: { default: { kind: 'pi', pool: 'paid' }, byClass: {} }, readable: false },
    { label: 'readable parent', pools: { paid: { concurrency: 1, parent: 'codex' }, codex: paid }, readable: true },
    { label: 'unreadable parent', pools: { paid: { concurrency: 1, parent: 'outer' }, outer: paid }, readable: false },
  ]
  it.each(poolCases)('validates an ending window with $label', async ({ pools, taskAgents, readable }) => {
    const attempt = laneDaemon('paid', [], { pools, taskAgents, configuredReader: true }).then(session => session.close())
    if (readable) await expect(attempt).resolves.toBeUndefined()
    else await expect(attempt).rejects.toThrow('pool paid has no readable window budget')
  })

  it('refuses a named window pool with no reader before starting the daemon', async () => {
    const attempt = laneDaemon('paid', [], {
      pools: { paid: { concurrency: 1, budget: { shape: 'window', ceilingPct: 95, pace: 'none' } } },
      configuredReader: true,
    }).then(async (session) => { await session.close() })
    await expect(attempt).rejects.toThrow('Invalid lanes.noon.endsWith; pool paid has no readable window budget')
  })

  it('refuses a config whose end line could never close the lane', async () => {
    await expect(laneDaemon('codx')).rejects.toThrow('Invalid lanes.noon.endsWith; no pool is named codx')
    await expect(laneDaemon('other')).rejects.toThrow('pool other has no window budget')
  })
})
