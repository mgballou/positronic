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
      const first = await session.nextDecision()
      expect(first.phase).toBe('reporting')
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
