/**
 * **A run needs a maximum life.**
 *
 * The night this is written against: the 26 August midnight daemon was alive at
 * 12:41 against a lane whose cutoff was 08:00 — in `Settling` since 07:35:01,
 * holding 395 MB and a 10.5 MB log, waiting on a task that had been restarted
 * and would never resolve. Nothing in the loop could end it and a person did.
 *
 * These hold that run artificially past the bound and assert it ends itself,
 * names the phase it could not leave, and names the unfinished work.
 */

import { describe, expect, it } from 'vitest'

import { MAX_LIFE_OF_A_SPAN, MAX_LIFE_UNBOUNDED, decide } from '../src/decide.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  absPath,
  costPerPoint,
  dollars,
  duration,
  eventId,
  instant,
  laneId,
  lockId,
  mins,
  paneId,
  percent,
  runId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Origin, Task } from '../src/queue.js'

const ZONE = zone('America/New_York')

/** 00:05, the midnight lane's real start. */
const STARTED: Instant = instant(1_787_461_500_000)
/** 08:00, its real cutoff. The span is 7h55m. */
const DEADLINE: Instant = instant(1_787_489_940_000)

const SPAN = DEADLINE - STARTED
const BOUND = duration(SPAN * MAX_LIFE_OF_A_SPAN + mins(30))
const CUTOFF = SPAN + mins(30)

const at = (span: number): Instant => instant(STARTED + span)

const SEED: RunSeed = {
  zone: ZONE,
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const STUCK_TASK = taskId('finished-task-restarted-hangs')
const LOCK = lockId('workspaceLock')
const PANE = paneId('wG:p1')

const held: Task = {
  id: STUCK_TASK,
  budget: dollars(7),
  minutes: mins(240),
  lock: LOCK,
  brief: 'queue/briefs/x.md',
}

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-08-26-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  startedAt: STARTED,
  ...over,
})

/** The night as it happened: settling, one task that will never resolve. */
const settling = run({
  phase: 'settling',
  queue: [held],
  started: [STUCK_TASK],
  running: [{ task: held, pane: PANE, since: at(mins(60)) }],
  locks: [{ lock: LOCK, by: STUCK_TASK }],
})

const overranEvent = (state: RunState, now: Instant) =>
  decide(state, now).events.find((e) => e.kind === 'run.overran')

describe('a run inside its maximum life', () => {
  it('asks every pane once and waits through the last millisecond of grace', () => {
    const other = { ...held, id: taskId('another') }
    const active = { ...settling, running: [...settling.running, { task: other, pane: paneId('second'), since: STARTED }] }
    expect(decide(active, DEADLINE).commands).toEqual([STUCK_TASK, other.id].map((task) =>
      ({ kind: 'wrap-up', task, cutoff: at(CUTOFF) })))
    const asked = reduce(active, {
      ...caused('asked', DEADLINE), kind: 'task.wrap_up_asked', task: other.id, cutoff: at(CUTOFF),
    })
    expect(decide(asked, at(CUTOFF - 1)).commands).toEqual([{ kind: 'wrap-up', task: STUCK_TASK, cutoff: at(CUTOFF) }])
    expect(overranEvent(asked, at(CUTOFF - 1))).toBeUndefined()
  })

  it('ends on the local recap without waiting for a reply or declaring an overrun', () => {
    const now = at(CUTOFF + 1000)
    const state = run({ phase: 'reporting', recap: { kind: 'midnight', at: now, answered: false, delivered: false } })
    expect(decide(state, now)).toEqual({ phase: 'idle', commands: [], events: [] })
  })

  it('abandons at the cutoff even when the daemon missed the entire grace period', () => {
    const decision = decide(settling, at(CUTOFF))
    expect(decision.commands[0]).toEqual({ kind: 'abandon', task: STUCK_TASK, why: 'deadline' })
    expect(decision.phase).toBe('reporting')
  })
})

describe('a run held past its maximum life', () => {
  /** 12:41, where the real one was when a person killed it. */
  const killed = at(mins(756))
  const decided = decide(settling, killed)

  it('ends the run rather than settling forever', () => {
    expect(decided.phase).toBe('reporting')
  })

  it('names the phase it could not leave, and how long against how long it had', () => {
    const said = overranEvent(settling, killed)
    expect(said).toMatchObject({
      kind: 'run.overran',
      phase: 'settling',
      alive: mins(756),
      limit: BOUND,
    })
  })

  it('names what it was still holding', () => {
    expect(overranEvent(settling, killed)).toMatchObject({
      running: [STUCK_TASK],
      locks: [LOCK],
      fault: null,
    })
  })

  it('abandons remaining tasks before the recap', () => {
    const kinds = decided.commands.map((c) => c.kind)
    expect(kinds[0]).toBe('abandon')
    expect(kinds).not.toContain('nudge')
  })

  it('still reports, because this is the night he needs to read', () => {
    expect(decided.commands).toContainEqual({ kind: 'publish', recap: 'midnight' })
    expect(decided.commands).toContainEqual({ kind: 'wake', prompt: 'build-recap' })
  })

  it('says it once, however many ticks it spends reporting', () => {
    const said = run({
      ...settling,
      phase: 'reporting',
      overran: { at: killed, phase: 'settling' },
    })
    expect(overranEvent(said, at(mins(800)))).toBeUndefined()
  })

  it('does not ask for more work on its way out', () => {
    const asking = run({
      ...settling,
      phase: 'feed-queue',
      overran: { at: killed, phase: 'settling' },
      queue: [],
      started: [],
      running: [],
    })
    const prompts = decide(asking, at(mins(800))).commands.flatMap((c) =>
      c.kind === 'wake' ? [c.prompt] : [],
    )
    expect(prompts).not.toContain('queue-empty')
  })
})

describe('a phase nothing else bounds', () => {
  const killed = at(mins(756))

  /** §6.1's rare, expensive last resort still holds the daemon open forever. */
  it('ends a stuck run too', () => {
    expect(decide(run({ ...settling, phase: 'stuck' }), killed).phase).toBe('reporting')
  })

  it('leaves an idle run alone — that is a run already over', () => {
    expect(decide(run({ ...settling, phase: 'idle' }), killed).phase).toBe('idle')
  })

  it('uses the absolute deadline even without a known start', () => {
    expect(decide(run({ ...settling, startedAt: null }), killed).phase).toBe('reporting')
  })
})

describe('a lane with no cutoff', () => {
  const nomad = run({ ...settling, deadline: null })

  it('is bounded by the day its run id is named after', () => {
    expect(decide(nomad, at(MAX_LIFE_UNBOUNDED - mins(1))).phase).toBe('settling')
    expect(decide(nomad, at(MAX_LIFE_UNBOUNDED + mins(1))).phase).toBe('reporting')
  })

  it('reports the bound it was measured against', () => {
    expect(overranEvent(nomad, at(MAX_LIFE_UNBOUNDED + mins(1)))).toMatchObject({
      limit: MAX_LIFE_UNBOUNDED,
    })
  })
})

describe('a run whose cutoff a person moved', () => {
  const moved = (from: RunState, until: Instant): RunState => reduce(from, {
    id: eventId('until-1'), kind: 'run.until_set', until, at: at(mins(30)), origin: { kind: 'human', via: 'cli' }, causedBy: null,
  })

  it('starts nothing that would run past it, and leaves what runs alone', () => {
    const waiting: Task = { ...held, id: taskId('waiting-row'), minutes: mins(60), lock: null, cwd: absPath('/work/x') }
    const night = run({ phase: 'dispatching', queue: [waiting] })
    const starts = (state: RunState, now: Instant) => decide(state, now).commands.filter((c) => c.kind === 'start-task')
    expect(starts(night, at(mins(40)))).toHaveLength(1)
    const early = moved(night, at(mins(90)))
    expect(early.deadline).toBe(at(mins(90)))
    expect(starts(early, at(mins(40)))).toEqual([])
    const after = decide(moved(settling, at(mins(90))), at(mins(100)))
    expect(after.phase).toBe('settling')
    expect(after.commands.map((c) => c.kind)).not.toContain('abandon')
  })

  it('gives a running row the time the first cutoff gave it', () => {
    const early = moved(settling, at(mins(90)))
    expect(decide(early, at(mins(180))).phase).toBe('settling')
    expect(overranEvent(early, at(mins(756)))).toMatchObject({ limit: BOUND })
  })

  it('wraps a running row up at the first cutoff, and closes at the new one once nothing runs', () => {
    const early = moved(settling, at(mins(90)))
    expect(decide(early, at(SPAN - 1)).commands.map((c) => c.kind)).not.toContain('wrap-up')
    expect(decide(early, DEADLINE).commands).toEqual([{ kind: 'wrap-up', task: STUCK_TASK, cutoff: at(CUTOFF) }])
    expect(decide(early, at(CUTOFF)).commands[0]).toEqual({ kind: 'abandon', task: STUCK_TASK, why: 'deadline' })
    const published = { ...early, phase: 'reporting' as const, running: [], recap: { kind: 'midnight' as const, at: at(mins(100)), answered: false, delivered: false } }
    expect(decide(published, at(mins(120))).phase).toBe('idle')
  })

  it('keeps supervising a row admitted under an intermediate extension', () => {
    const outset = run({ ...settling, deadline: at(mins(60)), running: [{ task: held, pane: PANE, since: at(mins(70)) }] })
    const shortened = moved(moved(outset, at(mins(360))), at(mins(80)))
    expect(shortened.deadline).toBe(at(mins(80)))
    expect(decide(shortened, at(mins(125))).phase).toBe('settling')
    // Half again the six-hour span, and the wrap-up grace.
    expect(overranEvent(shortened, at(mins(571)))).toMatchObject({ limit: mins(570) })
  })

  it('keeps the first cutoff however often it moves, and a lane with none keeps its day', () => {
    expect(moved(moved(settling, at(mins(90))), at(mins(80)))).toMatchObject({ deadline: at(mins(80)), previousMaxLife: BOUND })
    expect(decide(moved(run({ ...settling, deadline: null }), at(mins(90))), at(mins(756))).phase).toBe('settling')
  })
})

/* ------------------------------------------------------------ the log -- */

const THE_MACHINE: Origin = { kind: 'schedule' }

const caused = (s: string, when: Instant) => ({
  id: eventId(s),
  at: when,
  origin: THE_MACHINE,
  causedBy: null,
})

const KILLED = at(mins(756))

describe('what the log remembers', () => {
  it('takes the run\u2019s start from run.started, not from the claim', () => {
    const start: Event = { ...caused('started', STARTED), kind: 'run.started' }
    expect(reduce(EMPTY_RUN_STATE(SEED), start).startedAt).toBe(STARTED)
  })

  it('forgets both when the run ends', () => {
    const end: Event = {
      ...caused('ended', at(mins(760))),
      kind: 'run.ended',
      outcome: 'overran',
    }
    const ended = reduce(run({ overran: { at: KILLED, phase: 'settling' } }), end)
    expect(ended.startedAt).toBeNull()
    expect(ended.overran).toBeNull()
  })

  it('remembers the backstop firing, and in which phase', () => {
    const said: Event = {
      ...caused('overran', KILLED),
      kind: 'run.overran',
      phase: 'settling',
      alive: mins(756),
      limit: BOUND,
      running: [STUCK_TASK],
      locks: [LOCK],
      fault: null,
    }
    expect(reduce(settling, said).overran).toEqual({ at: KILLED, phase: 'settling' })
  })
})
