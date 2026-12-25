import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { WorldEvidence } from '../src/commitment.js'
import { decide } from '../src/decide.js'
import type { Event, Phase, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, PHASES, replay } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  agentName,
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  laneId,
  lockId,
  mins,
  paneId,
  percent,
  ruleId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const ZONE = zone('America/New_York')

const NOW: Instant = instant(1_787_461_650_000)
const RESET: Instant = instant(1_787_475_600_000)
const TEN_AM: Instant = instant(1_787_493_600_000)
const DEADLINE: Instant = instant(1_787_486_400_000)
const PAST_DEADLINE: Instant = instant(DEADLINE + mins(29))

const SEED: RunSeed = {
  zone: ZONE,
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const GPU = lockId('gpu')

const GAUNTLET = taskId('threejs-gauntlet-vs-the-pipeline')
const STYLE = taskId('style-transfer-feminine-presentation')
const PLINTH = taskId('threejs-plinth-boundary-per-room')
const BRIDGE = taskId('render-the-3d-the-asset-was-blocking')
const PATIENT = taskId('waiting-on-something-that-is-not-coming')

const gauntlet: Task = {
  id: GAUNTLET,
  budget: dollars(40),
  minutes: mins(240),
  lock: GPU,
  brief: 'queue/briefs/x.md',
}
const style: Task = {
  id: STYLE,
  budget: dollars(14),
  minutes: mins(120),
  lock: GPU,
  brief: 'queue/briefs/x.md',
}
const plinth: Task = {
  id: PLINTH,
  budget: dollars(6),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/x.md',
}

const bridge: Task = {
  id: BRIDGE,
  budget: dollars(6),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/x.md',
  preconditions: [{ kind: 'file-exists', glob: 'assets/*/*.png' }],
}

const patient: Task = {
  id: PATIENT,
  budget: dollars(6),
  minutes: mins(600),
  lock: null,
  brief: 'queue/briefs/x.md',
  preconditions: [{ kind: 'file-exists', glob: 'assets/*/*.png' }],
}

const PANE = paneId('wG:p1')
const FIVE_AM = clockFace('5:00am')
const TEN = clockFace('10:00am')

const reading = (spent: number, face = FIVE_AM): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: face,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

const ROOM: readonly WindowReading[] = [reading(42)]
const FULL: readonly WindowReading[] = [reading(87)]
const FULL_LATER: readonly WindowReading[] = [reading(87, TEN)]

const EMPTY_WORLD: WorldEvidence = { finished: [], paths: [], signals: [] }
const ASSET_LANDED: WorldEvidence = {
  finished: [],
  paths: ['assets/room-01/hero.png'],
  signals: [],
}

const run = (over: Partial<RunState>): RunState => ({ ...EMPTY_RUN_STATE(SEED), ...over })

const runningGauntlet: RunState['running'] = [
  { task: gauntlet, pane: PANE, since: instant(1_787_458_020_000) },
]

const MARATHON = taskId('a-task-whose-own-backstop-is-still-hours-out')

const marathon: Task = {
  id: MARATHON,
  budget: dollars(12),
  minutes: mins(720),
  lock: null,
  brief: 'queue/briefs/x.md',
}

const runningMarathon: RunState['running'] = [
  { task: marathon, pane: paneId('wM:p1'), since: instant(1_787_458_020_000) },
]

const phaseOf = (state: RunState, now: Instant = NOW): Phase => decide(state, now).phase

const commandKinds = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.map((c) => c.kind)

const prompts = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

const starts = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'start-task' ? [String(c.task)] : []))

describe('holding, before the reset', () => {
  const held = run({
    phase: 'holding',
    queue: [plinth],
    readings: ROOM,
    holdUntil: RESET,
  })

  it('stays holding', () => {
    expect(phaseOf(held)).toBe('holding')
  })

  it('commands nothing', () => {
    expect(decide(held, NOW).commands).toEqual([])
  })

  it('records nothing', () => {
    expect(decide(held, NOW).events).toEqual([])
  })
})

describe('holding, at the reset', () => {
  const held = run({
    phase: 'holding',
    queue: [plinth],
    readings: ROOM,
    holdUntil: RESET,
  })

  it('moves to dispatching', () => {
    expect(phaseOf(held, RESET)).toBe('dispatching')
  })

  it('starts the work it was holding', () => {
    expect(starts(held, RESET)).toEqual([PLINTH])
  })

  it('holds no further', () => {
    expect(commandKinds(held, RESET)).not.toContain('hold-until')
  })
})

describe('holding, at the reset, with a run still carrying work', () => {
  const held = run({
    phase: 'holding',
    queue: [gauntlet, plinth],
    started: [GAUNTLET],
    running: runningGauntlet,
    locks: [{ lock: GPU, by: GAUNTLET }],
    readings: ROOM,
    holdUntil: RESET,
  })

  /**
   * Decision 66 — it used to wake her with `resume-after-limit`, which asks
   * her to restart what died. The pane survived the hold, so the work is
   * continued in place instead and nothing is redone.
   */
  it('continues the work in the pane that was already doing it', () => {
    expect(decide(held, RESET).commands).toContainEqual({
      kind: 'continue',
      task: GAUNTLET,
      pane: PANE,
    })
  })

  it('does not ask her to restart it', () => {
    expect(prompts(held, RESET)).not.toContain('resume-after-limit')
  })

  it('resumes rather than giving up', () => {
    expect(phaseOf(held, RESET)).toBe('dispatching')
  })
})

describe('holding, at the reset, and the window still reads full', () => {
  const held = run({
    phase: 'holding',
    queue: [plinth],
    readings: FULL_LATER,
    holdUntil: RESET,
  })

  it('holds again rather than giving up', () => {
    expect(phaseOf(held, RESET)).toBe('holding')
  })

  it('holds until the new reset', () => {
    expect(decide(held, RESET).commands.find((c) => c.kind === 'hold-until')?.at).toBe(TEN_AM)
  })

  it('says the window is exhausted', () => {
    expect(prompts(held, RESET)).toEqual(['window-exhausted'])
  })

  it('starts nothing', () => {
    expect(starts(held, RESET)).toEqual([])
  })
})

/**
 * Row 36 of the 24 September review. `window-exhausted` goes before `run.held`
 * is written, so a daemon killed between them leaves `holding` with no instant
 * to hold to, and the successor holds again. The ask row is what says the
 * first hold was already announced; `run.held` spends it.
 */
describe('holding, over a hold its owner announced and never logged', () => {
  const MACHINE = { kind: 'core', rule: ruleId('the-state-machine') } as const
  const said: Event = {
    id: eventId('000000000001'),
    at: NOW,
    kind: 'prompt.sent',
    prompt: 'window-exhausted',
    to: agentName('the-assistant'),
    slots: {},
    origin: MACHINE,
    causedBy: null,
  }
  const logged = (why: 'window-full' | 'fault-backoff'): Event => ({
    id: eventId('000000000002'),
    at: NOW,
    kind: 'run.held',
    until: RESET,
    why,
    origin: MACHINE,
    causedBy: null,
  })
  const unlogged = run({ phase: 'holding', queue: [plinth], readings: FULL, holdUntil: null })

  it('holds without saying it a second time', () => {
    const state = replay([said], unlogged)
    expect(commandKinds(state)).toContain('hold-until')
    expect(prompts(state)).toEqual([])
  })

  it('says it when the owner died before it went', () => {
    expect(prompts(unlogged)).toEqual(['window-exhausted'])
  })

  it('says it again at the next hold, once the first was logged', () => {
    const state = replay([said, logged('window-full')], { ...unlogged, readings: FULL_LATER })
    expect(state.asked['window-exhausted']).toBeUndefined()
    expect(prompts(state, RESET)).toEqual(['window-exhausted'])
  })

  it('keeps the ask across a hold that is not for the window', () => {
    const state = replay([said, logged('fault-backoff')], unlogged)
    expect(state.asked['window-exhausted']).toMatchObject({ asks: 1, landed: 1 })
  })
})

describe('holding, when the deadline passes first', () => {
  const held = run({
    phase: 'holding',
    queue: [plinth],
    readings: ROOM,
    holdUntil: TEN_AM,
  })

  it('settles', () => {
    expect(phaseOf(held, PAST_DEADLINE)).toBe('settling')
  })

  it('starts nothing past the deadline', () => {
    expect(starts(held, PAST_DEADLINE)).toEqual([])
  })

  it('holds nothing past the deadline', () => {
    expect(decide(held, PAST_DEADLINE).commands).toEqual([])
  })
})

describe('settling, while a task is still running', () => {
  const waiting = run({
    phase: 'settling',
    queue: [gauntlet],
    started: [GAUNTLET],
    running: runningGauntlet,
    readings: ROOM,
  })

  it('waits', () => {
    expect(phaseOf(waiting)).toBe('settling')
  })

  it('does not end it', () => {
    expect(decide(waiting, NOW).commands).toEqual([])
  })

  it('waits past the deadline too', () => {
    expect(phaseOf(waiting, PAST_DEADLINE)).toBe('settling')
  })

  it('cleans up behind nothing', () => {
    expect(commandKinds(waiting, PAST_DEADLINE)).not.toContain('requeue')
  })
})

describe('settling, and a task that will never write a sentinel', () => {
  const STARTED_AT: Instant = instant(1_788_069_600_000)
  const LAST_SIGNAL: Instant = instant(1_788_070_051_000)
  const PAST_BACKSTOP: Instant = instant(1_788_072_720_000)

  const stalled: Task = {
    id: taskId('constructed-abandoned-task'),
    budget: dollars(9),
    minutes: mins(40),
    lock: null,
    brief: 'queue/briefs/x.md',
  }

  const stuck = run({
    phase: 'settling',
    queue: [stalled],
    started: [stalled.id],
    running: [{ task: stalled, pane: paneId('wX:p1'), since: STARTED_AT }],
    signals: [{ task: stalled.id, signals: [{ kind: 'file-changed', at: LAST_SIGNAL }] }],
    deadline: instant(1_788_081_600_000),
  })

  it('nudges a quiet row even after its estimate has passed', () => {
    expect(decide(stuck, PAST_BACKSTOP).commands).toEqual([
      { kind: 'nudge', task: stalled.id, attempt: 1 },
    ])
  })

  it('is still settling while it nudges it', () => {
    expect(phaseOf(stuck, PAST_BACKSTOP)).toBe('settling')
  })
})

describe('settling, with time and headroom left', () => {
  const settled = run({ phase: 'settling', queue: [plinth], readings: ROOM })

  it('feeds the queue', () => {
    expect(phaseOf(settled)).toBe('feed-queue')
  })

  it('commands nothing on the way', () => {
    expect(decide(settled, NOW).commands).toEqual([])
  })
})

describe('settling, with no time or no headroom', () => {
  it('reports when the deadline has gone', () => {
    const settled = run({ phase: 'settling', queue: [plinth], readings: ROOM })
    expect(phaseOf(settled, PAST_DEADLINE)).toBe('reporting')
  })

  it('reports when the window is full', () => {
    const settled = run({ phase: 'settling', queue: [plinth], readings: FULL })
    expect(phaseOf(settled)).toBe('reporting')
  })
})

describe('feed queue, when something is runnable', () => {
  const feeding = run({ phase: 'feed-queue', queue: [plinth], readings: ROOM })

  it('selects it', () => {
    expect(starts(feeding)).toEqual([PLINTH])
  })

  it('says so', () => {
    expect(prompts(feeding)).toEqual(['feed-queue'])
  })

  it('goes back to dispatching', () => {
    expect(phaseOf(feeding)).toBe('dispatching')
  })
})

describe('feed queue, when nothing is runnable', () => {
  const blocked = run({
    phase: 'feed-queue',
    queue: [style],
    locks: [{ lock: GPU, by: GAUNTLET }],
    readings: ROOM,
  })

  it('reports', () => {
    expect(phaseOf(blocked)).toBe('reporting')
  })

  it('starts nothing', () => {
    expect(starts(blocked)).toEqual([])
  })

  it('logs the refusal like any other', () => {
    expect(decide(blocked, NOW).events.map((e) => e.kind)).toEqual(['run.no_room'])
  })

  it('asks nothing it has no reason to ask', () => {
    expect(prompts(blocked)).toEqual([])
  })
})

describe('feed queue, when nothing is runnable and work is still going', () => {
  const busy = run({
    phase: 'feed-queue',
    queue: [gauntlet, style],
    started: [GAUNTLET],
    running: runningGauntlet,
    locks: [{ lock: GPU, by: GAUNTLET }],
    readings: ROOM,
  })

  it('does not publish over a working agent', () => {
    expect(phaseOf(busy)).not.toBe('reporting')
  })

  it('goes back to dispatching instead', () => {
    expect(phaseOf(busy)).toBe('dispatching')
  })
})

describe('feed queue, when the queue holds nothing', () => {
  /** F-47 — a lane that refills. `refill` defaults off, and the run just ends. */
  const empty = run({ phase: 'feed-queue', queue: [], readings: ROOM, refill: true })

  it('asks whether it is empty or unreadable', () => {
    expect(prompts(empty)).toEqual(['queue-empty'])
  })

  /**
   * F-48 — *"you writing a recap before adding more tasks is incorrect."* Nearly
   * seven hours from the deadline, an emptied queue is a request for work.
   */
  it('waits rather than reporting, with the deadline hours away', () => {
    expect(phaseOf(empty)).toBe('feed-queue')
  })

  /** A lane that does not refill still ends on an empty queue. That is noon. */
  it('reports when the lane does not refill', () => {
    const scoped = run({ phase: 'feed-queue', queue: [], readings: ROOM, refill: false })
    expect(phaseOf(scoped)).toBe('reporting')
    expect(prompts(scoped)).toEqual([])
  })

  /**
   * Under the margin it may end early: a task started now produces a *Still
   * going* line and no result, so asking for one is the same mistake earlier.
   */
  it('reports inside the last hour', () => {
    const late = instant(DEADLINE - mins(30))
    expect(decide(empty, late).phase).toBe('reporting')
    expect(prompts(empty, late)).toEqual([])
  })

  it('still waits an hour and one minute out', () => {
    expect(decide(empty, instant(DEADLINE - mins(61))).phase).toBe('feed-queue')
  })
})

describe('feed queue, and a wait that can no longer end in time', () => {
  const stranded = run({
    phase: 'feed-queue',
    queue: [patient],
    world: EMPTY_WORLD,
    readings: ROOM,
  })

  it('says the precondition has expired', () => {
    expect(prompts(stranded)).toEqual(['precondition-expired'])
  })

  // The wait expires on the row's plan, not its backstop.
  it('says nothing while the row plan could still finish in time', () => {
    const planned = run({
      phase: 'feed-queue',
      queue: [{ ...patient, planMinutes: mins(30) }],
      world: EMPTY_WORLD,
      readings: ROOM,
    })
    expect(prompts(planned)).toEqual([])
  })

  it('leaves the task where it is', () => {
    expect(commandKinds(stranded)).not.toContain('abandon')
  })

  it('says nothing about it while it could still finish in time', () => {
    const room = run({
      phase: 'feed-queue',
      queue: [bridge],
      world: EMPTY_WORLD,
      readings: ROOM,
    })
    expect(prompts(room)).toEqual([])
  })
})

describe('the asset bridge, end to end', () => {
  const waiting = run({
    phase: 'dispatching',
    queue: [bridge],
    world: EMPTY_WORLD,
    readings: ROOM,
  })

  const landed = run({
    phase: 'dispatching',
    queue: [bridge],
    world: ASSET_LANDED,
    readings: ROOM,
  })

  const feeding = run({
    phase: 'feed-queue',
    queue: [bridge],
    world: ASSET_LANDED,
    readings: ROOM,
  })

  it('keeps dispatching while the world has not answered', () => {
    expect(phaseOf(waiting)).toBe('dispatching')
  })

  it('starts nothing while the world has not answered', () => {
    expect(starts(waiting)).toEqual([])
  })

  it('logs the refusal while the world has not answered', () => {
    expect(decide(waiting, NOW).events.map((e) => e.kind)).toEqual(['run.no_room'])
  })

  it('feeds the queue once the file has landed', () => {
    expect(phaseOf(landed)).toBe('feed-queue')
  })

  it('takes no special path to get there', () => {
    expect(decide(landed, NOW).commands).toEqual([])
  })

  it('picks the unblocked task up', () => {
    expect(starts(feeding)).toEqual([BRIDGE])
  })

  it('says feed-queue as it does', () => {
    expect(prompts(feeding)).toEqual(['feed-queue'])
  })

  it('returns to dispatching with it', () => {
    expect(phaseOf(feeding)).toBe('dispatching')
  })
})

describe('a run whose last task resolves with window and time left', () => {
  const done = run({
    phase: 'dispatching',
    queue: [plinth],
    started: [PLINTH],
    sentinels: [{ task: PLINTH, seenAt: NOW }],
    readings: ROOM,
  })

  const settled = run({ ...done, phase: 'settling' })

  it('does not go straight to reporting', () => {
    expect(phaseOf(done)).not.toBe('reporting')
  })

  it('settles', () => {
    expect(phaseOf(done)).toBe('settling')
  })

  it('goes on to feed the queue rather than to report', () => {
    expect(phaseOf(settled)).toBe('feed-queue')
  })

  it('starts nothing it has already run', () => {
    expect(starts(done)).toEqual([])
  })
})

describe('a run the deadline has closed', () => {
  const late = run({
    phase: 'dispatching',
    queue: [style],
    readings: [],
    deadline: instant(NOW + mins(30)),
  })

  it('settles rather than dispatching into nothing', () => {
    expect(phaseOf(late)).toBe('settling')
  })

  /** And says why a seat stands empty with time on the clock, once, as it closes. */
  it('keeps logging the refusal', () => {
    expect(decide(late, NOW).events.map((e) => e.kind)).toEqual([
      'run.no_room',
      'run.nothing_fits',
    ])
  })
})

describe('reporting', () => {
  const reporting = run({ phase: 'reporting', lane: laneId('midnight'), queue: [plinth] })

  it('asks first whether anything was said and never written down', () => {
    expect(decide(reporting, NOW).commands[0]).toEqual({
      kind: 'wake',
      prompt: 'instruction-uncaptured',
    })
  })

  it('publishes', () => {
    expect(commandKinds(reporting)).toContain('publish')
  })

  /**
   * F-35 — under the run's **title**, which a scheduled run takes from its
   * lane. This read `state.lane` directly, and that is the line that made two
   * runs a day the most the build could name.
   */
  it('publishes under the run title', () => {
    const titled = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      title: 'midnight',
      queue: [plinth],
    })
    expect(decide(titled, NOW).commands.find((c) => c.kind === 'publish')?.recap).toBe(
      'midnight',
    )
  })

  /**
   * The point of the field. An unscheduled run shares its lane with the
   * scheduled one — same queue, same concurrency, same deadline — and is called
   * something else, so its recap is a separate document rather than a second
   * one claiming to be the night.
   */
  it('publishes an unscheduled run under the name it was started with', () => {
    const adhoc = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      title: 'probe-1',
      queue: [plinth],
    })
    expect(decide(adhoc, NOW).commands.find((c) => c.kind === 'publish')?.recap).toBe('probe-1')
  })

  it('asks her to build the recap', () => {
    expect(prompts(reporting)).toContain('build-recap')
  })

  /**
   * It used to reach `Idle` in the same tick it emitted the publish, so the
   * receipt could never arrive before the run ended. The first launchd run made
   * that concrete: it published at 16:09:32, ended seconds later, and the link
   * came back three minutes after `run.ended` — leaving the log recording a
   * recap as `local-only` that had in fact been published.
   */
  it('stays in reporting until the recap comes back', () => {
    expect(phaseOf(reporting)).toBe('reporting')
  })

  it('goes idle once a published receipt has landed', () => {
    const delivered = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      queue: [plinth],
      recap: { kind: 'midnight', at: NOW, delivered: true, answered: false },
    })
    expect(phaseOf(delivered)).toBe('idle')
  })

  it('asks for the recap only once, however long it holds', () => {
    const waiting = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      queue: [plinth],
      recap: { kind: 'midnight', at: NOW, delivered: false, answered: false },
    })
    expect(commandKinds(waiting)).toEqual([])
  })

  /**
   * §6.6 — a recap on disk that he can open is a delivered recap. Waiting
   * longer for a link would trade a delivery problem for a run that never ends,
   * which is the worse mistake.
   */
  it('gives up on the link rather than the run', () => {
    const stale = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      queue: [plinth],
      recap: {
        kind: 'midnight',
        at: instant(NOW - mins(11)),
        delivered: false,
        answered: false,
      },
    })
    expect(phaseOf(stale)).toBe('idle')
  })

  it('publishes under no kind when the run was never titled', () => {
    const nameless = run({ phase: 'reporting', queue: [plinth] })
    expect(decide(nameless, NOW).commands.find((c) => c.kind === 'publish')?.recap).toBe('')
  })
})

describe('every phase, as a property', () => {
  const aPhase = fc.constantFrom<Phase>(...PHASES)

  const anInstant = fc.constantFrom<Instant>(NOW, RESET, DEADLINE, PAST_DEADLINE)

  const aState = (phase: Phase): RunState =>
    run({ phase, queue: [gauntlet, style, plinth, bridge], readings: ROOM, holdUntil: RESET })

  it('always names a phase the machine has', () => {
    fc.assert(
      fc.property(aPhase, anInstant, (phase, now) => {
        expect(PHASES).toContain(decide(aState(phase), now).phase)
      }),
    )
  })

  it('gives the same answer twice for the same state', () => {
    fc.assert(
      fc.property(aPhase, anInstant, (phase, now) => {
        expect(decide(aState(phase), now)).toEqual(decide(aState(phase), now))
      }),
    )
  })

  it('never ends a working task before the grace period expires', () => {
    fc.assert(
      fc.property(aPhase, anInstant, (phase, now) => {
        const state = run({
          phase,
          queue: [marathon],
          started: [MARATHON],
          running: runningMarathon,
          readings: ROOM,
          holdUntil: RESET,
        })
        expect(decide(state, now).commands.some((c) => c.kind === 'abandon')).toBe(false)
      }),
    )
  })
})

/**
 * F-40 — the wait is for an answer, and a `local-only` receipt is one.
 *
 * `Reporting` held on `recap.delivered`, which is true only of a link. So an
 * agent that published locally and said so — which §6.6 and the prompt both
 * call a success — left the run sitting for the whole `recapWait` waiting for a
 * link it had just been told was not coming. The first probe run held ten
 * minutes past its own answer, with nothing left to happen.
 */
describe('reporting, once somebody has answered', () => {
  it('ends on a local-only receipt, because that is an answer', () => {
    const answered = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      title: 'midnight',
      queue: [plinth],
      recap: { kind: 'midnight', at: NOW, delivered: false, answered: true },
    })
    expect(phaseOf(answered)).toBe('idle')
  })

  /**
   * The distinction the field exists for. The daemon's own `local-only` — the
   * publisher's fallback when the agent would not take the prompt at all — is
   * not a reply, so the run keeps waiting and `recapWait` still governs.
   */
  it('keeps waiting when the only receipt is the daemon own', () => {
    const unanswered = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      title: 'midnight',
      queue: [plinth],
      recap: { kind: 'midnight', at: NOW, delivered: false, answered: false },
    })
    expect(phaseOf(unanswered)).toBe('reporting')
  })

  it('still ends on a link, answered or not', () => {
    const linked = run({
      phase: 'reporting',
      lane: laneId('midnight'),
      title: 'midnight',
      queue: [plinth],
      recap: { kind: 'midnight', at: NOW, delivered: true, answered: false },
    })
    expect(phaseOf(linked)).toBe('idle')
  })
})
