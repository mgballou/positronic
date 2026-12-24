import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { remainingCommitment } from '../src/commitment.js'
import { TICK_INTERVAL, decide } from '../src/decide.js'
import type { Escalation, Event, Phase, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, PHASES, reduce } from '../src/event.js'
import type { Fault, Recovery } from '../src/fault.js'
import { RECOVERY } from '../src/fault.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  laneId,
  mins,
  paneId,
  percent,
  runId,
  secs,
  sessionId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Origin, Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const ZONE = zone('America/New_York')

const NOW: Instant = instant(1_787_461_650_000)
const DEADLINE: Instant = instant(1_787_486_400_000)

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

const ORPHAN = taskId('threejs-gauntlet-vs-the-pipeline')
const NEXT = taskId('style-transfer-feminine-presentation')

const orphan: Task = {
  id: ORPHAN,
  budget: dollars(7),
  minutes: mins(240),
  lock: null,
  brief: 'queue/briefs/x.md',
}
const next: Task = {
  id: NEXT,
  budget: dollars(14),
  minutes: mins(120),
  lock: null,
  brief: 'queue/briefs/x.md',
}

const PANE = paneId('wG:p1')
const SINCE: Instant = instant(1_787_458_020_000)

const reading = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('5:00am'),
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

const ROOM: readonly WindowReading[] = [reading(42)]

const run = (over: Partial<RunState>): RunState => ({ ...EMPTY_RUN_STATE(SEED), ...over })

const working: RunState['running'] = [{ task: orphan, pane: PANE, since: SINCE }]

const HER: Origin = { kind: 'agent', session: sessionId('s-1') }

const phaseOf = (state: RunState, now: Instant = NOW): Phase => decide(state, now).phase

const commandKinds = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.map((c) => c.kind)

const prompts = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

const eventKinds = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now).events.map((e) => e.kind)

/* ------------------------------------------------------------- faults -- */

const faulted = (fault: Fault, at: Instant = NOW, attempts = 0): RunState['fault'] => ({
  fault,
  since: at,
  attempts: Array.from({ length: attempts }, (_, i) => ({
    at: instant(at + secs(20) * (i + 1)),
    what: 'retried',
    result: 'still faulted',
  })),
})

const LOCKED: Fault = { kind: 'workspace-locked', path: '/repo/.git/index.lock' }
const NOBODY_MODELED: Fault = { kind: 'unknown', detail: 'nothing models this', snapshot: null }

describe('a fault raised while dispatching', () => {
  const hit = run({
    phase: 'dispatching',
    queue: [next],
    readings: ROOM,
    fault: faulted(LOCKED),
  })

  it('goes degraded', () => {
    expect(phaseOf(hit)).toBe('degraded')
  })

  it('starts nothing while it is faulted', () => {
    expect(commandKinds(hit)).toEqual([])
  })
})

describe('a fault raised while holding', () => {
  const held = run({
    phase: 'holding',
    queue: [next],
    readings: ROOM,
    holdUntil: instant(NOW + mins(60)),
    fault: faulted(LOCKED),
  })

  it('goes degraded', () => {
    expect(phaseOf(held)).toBe('degraded')
  })
})

describe('a known fault, on its first tick', () => {
  const degraded = run({
    phase: 'degraded',
    queue: [next],
    readings: ROOM,
    fault: faulted(LOCKED),
  })

  it('stays degraded rather than giving up', () => {
    expect(phaseOf(degraded)).toBe('degraded')
  })

  it('says nothing, because a git index lock retries silently', () => {
    expect(prompts(degraded)).toEqual([])
  })
})

describe('a known fault, waiting out its backoff', () => {
  const backing = run({
    phase: 'degraded',
    queue: [next],
    readings: ROOM,
    fault: faulted(LOCKED, NOW, 1),
  })

  const soon: Instant = instant(NOW + secs(25))

  it('stays degraded', () => {
    expect(phaseOf(backing, soon)).toBe('degraded')
  })

  it('holds until the next attempt is due', () => {
    expect(decide(backing, soon).commands).toEqual([
      { kind: 'hold-until', at: instant(NOW + secs(40)), why: 'fault-backoff' },
    ])
  })

  it('holds on the table interval and not on a guess', () => {
    const due = decide(backing, soon).commands[0]
    expect(due?.kind === 'hold-until' ? due.at - NOW : null).toBe(secs(40))
  })

  it('does not walk the interval forward while it waits', () => {
    expect(decide(backing, instant(soon + secs(5))).commands).toEqual(
      decide(backing, soon).commands,
    )
  })
})

describe('a known fault whose retry is due', () => {
  const due = run({
    phase: 'degraded',
    queue: [next],
    readings: ROOM,
    fault: faulted(LOCKED, NOW, 1),
  })

  it('stops holding once the interval has passed', () => {
    expect(decide(due, instant(NOW + secs(45))).commands).toEqual([])
  })

  it('is still degraded', () => {
    expect(phaseOf(due, instant(NOW + secs(45)))).toBe('degraded')
  })
})

describe('a known fault whose retries are spent', () => {
  const spent = run({
    phase: 'degraded',
    queue: [next],
    readings: ROOM,
    fault: faulted(LOCKED, NOW, 9),
  })

  it('escalates', () => {
    expect(phaseOf(spent)).toBe('escalating')
  })

  it('asks for a recovery', () => {
    expect(prompts(spent)).toEqual(['recover-unknown-state'])
  })
})

describe('a fault nobody modeled', () => {
  const unknown = run({
    phase: 'degraded',
    queue: [next],
    readings: ROOM,
    fault: faulted(NOBODY_MODELED),
  })

  it('escalates on the first tick', () => {
    expect(phaseOf(unknown)).toBe('escalating')
  })

  it('retries nothing at all first', () => {
    expect(commandKinds(unknown)).toEqual(['wake'])
  })

  it('asks for a recovery rather than a report', () => {
    expect(prompts(unknown)).toEqual(['recover-unknown-state'])
  })
})

describe('a harness fault says so once', () => {
  const gone: Fault = { kind: 'harness-unreachable', detail: 'socket refused' }

  it('names the failure on the first attempt', () => {
    const first = run({ phase: 'degraded', queue: [next], fault: faulted(gone) })
    expect(prompts(first)).toEqual(['harness-unreachable'])
  })

  it('does not repeat itself on the retries after it', () => {
    const later = run({ phase: 'degraded', queue: [next], fault: faulted(gone, NOW, 2) })
    expect(prompts(later, instant(NOW + mins(10)))).toEqual([])
  })
})

describe('a fault that cleared', () => {
  const cleared = run({ phase: 'degraded', queue: [next], readings: ROOM, fault: null })

  it('goes back to dispatching', () => {
    expect(phaseOf(cleared)).toBe('dispatching')
  })

  it('commands nothing until the run is back in dispatching', () => {
    expect(decide(cleared, NOW).commands).toEqual([])
  })
})

/* -------------------------------------------------------- recovering -- */

const CLAIMED = runId('run-2026-08-23-midnight')

const claim = (id: string, at: Instant): Event => ({
  id: eventId(id),
  at,
  origin: { kind: 'schedule' },
  causedBy: null,
  kind: 'run.claimed',
  runId: CLAIMED,
  lane: laneId('midnight'),
  title: 'midnight',
})

describe('a retry budget config widened', () => {
  const stuck: Fault = { kind: 'harness-unreachable', detail: 'socket refused' }

  const degraded = (attempts: number): RunState => ({
    ...run({ phase: 'degraded', queue: [next], readings: ROOM }),
    fault: {
      fault: stuck,
      since: NOW,
      attempts: Array.from({ length: attempts }, () => ({
        at: NOW,
        what: 'retried',
        result: 'refused',
      })),
    },
  })

  it('escalates at the shipped budget', () => {
    expect(phaseOf(degraded(6))).toBe('escalating')
  })

  it('keeps retrying when config widened the budget', () => {
    const wider = {
      ...RECOVERY,
      'harness-unreachable': {
        kind: 'retry-then-escalate',
        every: mins(1),
        upTo: 20,
      } as Recovery,
    }
    expect(decide(degraded(6), NOW, TICK_INTERVAL, wider).phase).toBe('degraded')
  })

  it('escalates at once when config narrowed it to none', () => {
    const narrower = { ...RECOVERY, 'harness-unreachable': { kind: 'escalate' } as Recovery }
    expect(decide(degraded(0), NOW, TICK_INTERVAL, narrower).phase).toBe('escalating')
  })
})

describe('two claims on one run id', () => {
  const successor = reduce(reduce(EMPTY_RUN_STATE(SEED), claim('e1', SINCE)), claim('e2', NOW))

  const lost = run({
    phase: 'dispatching',
    queue: [orphan, next],
    started: [ORPHAN],
    running: working,
    readings: ROOM,
    claims: successor.claims,
  })

  it('counts the second claim', () => {
    expect(successor.claims).toBe(2)
  })

  it('reads a dead predecessor and recovers', () => {
    expect(phaseOf(lost)).toBe('recovering')
  })

  it('says the loop crashed', () => {
    expect(prompts(lost)).toEqual(['loop-crashed'])
  })

  it('starts nothing new while the run has no owner', () => {
    expect(commandKinds(lost)).toEqual(['wake'])
  })

  it('is not read as ownerless once the work is adopted', () => {
    expect(phaseOf({ ...lost, adopted: [ORPHAN] })).toBe('dispatching')
  })

  it('does not call work this owner started itself an orphan', () => {
    const mine = {
      ...lost,
      claimedAt: NOW,
      running: [{ task: orphan, pane: paneId('wA:p1'), since: instant(NOW + mins(5)) }],
    }
    expect(phaseOf(mine)).toBe('dispatching')
  })

  it('still recovers work that predates the claim it took', () => {
    const theirs = {
      ...lost,
      claimedAt: NOW,
      running: [{ task: orphan, pane: paneId('wA:p1'), since: instant(NOW - mins(5)) }],
    }
    expect(phaseOf(theirs)).toBe('recovering')
  })

  it('sends no orphan prompt for work it started after recovering', () => {
    const mine = {
      ...lost,
      claimedAt: NOW,
      running: [{ task: orphan, pane: paneId('wA:p1'), since: instant(NOW + mins(5)) }],
    }
    expect(prompts(mine)).not.toContain('loop-crashed')
  })

  it('is not read as ownerless with nothing outstanding', () => {
    expect(phaseOf({ ...lost, started: [], running: [] })).toBe('dispatching')
  })
})

describe('a log whose final line was truncated', () => {
  const torn = run({
    phase: 'dispatching',
    queue: [orphan],
    started: [ORPHAN],
    running: working,
    readings: ROOM,
    droppedTail: true,
  })

  it('reaches the same state as a dead owner', () => {
    expect(phaseOf(torn)).toBe('recovering')
  })

  it('says the loop crashed', () => {
    expect(prompts(torn)).toEqual(['loop-crashed'])
  })
})

/* ------------------------------------------------------ the wall clock -- */

const line = (at: Instant, id: string): Event => ({
  id: eventId(id),
  at,
  kind: 'signal.seen',
  task: ORPHAN,
  signal: { kind: 'pane-painted', at },
})

const withTail = (gap: number): RunState =>
  run({
    phase: 'dispatching',
    queue: [next],
    readings: ROOM,
    recent: [line(instant(NOW - gap), 'a'), line(NOW, 'b')],
  })

describe('a wall-clock gap between two log lines', () => {
  const slept = withTail(mins(90))

  it('recovers', () => {
    expect(phaseOf(slept)).toBe('recovering')
  })

  it('says the loop stalled', () => {
    expect(prompts(slept)).toEqual(['loop-stalled'])
  })

  it('reads a gap inside the tick as ordinary', () => {
    expect(phaseOf(withTail(mins(5)))).toBe('dispatching')
  })

  it('takes the tick interval as a parameter', () => {
    expect(decide(withTail(mins(5)), NOW, secs(30)).phase).toBe('recovering')
  })

  it('defaults the tick to the one figure section 7 names', () => {
    expect(TICK_INTERVAL).toBe(mins(30))
  })

  it('reads the tail and not an old gap', () => {
    const healed = run({
      phase: 'dispatching',
      queue: [next],
      readings: ROOM,
      recent: [line(instant(NOW - mins(90)), 'a'), line(NOW, 'b'), line(NOW, 'c')],
    })
    expect(phaseOf(healed)).toBe('dispatching')
  })
})

/* ------------------------------------------------------ adoption -- */

describe('recovering with an orphan still working', () => {
  const recovering = run({
    phase: 'recovering',
    queue: [orphan, next],
    started: [ORPHAN],
    running: working,
    readings: ROOM,
    claims: 2,
  })

  it('adopts it', () => {
    expect(decide(recovering, NOW).commands).toContainEqual({
      kind: 'adopt',
      task: ORPHAN,
      pane: PANE,
    })
  })

  it('says the orphan was adopted', () => {
    expect(prompts(recovering)).toEqual(['orphan-adopted'])
  })

  it('goes back to dispatching', () => {
    expect(phaseOf(recovering)).toBe('dispatching')
  })

  it('re-attaches the budget by putting the task back under the run', () => {
    const adopted = reduce(recovering, {
      id: eventId('e9'),
      at: NOW,
      origin: HER,
      causedBy: null,
      kind: 'task.adopted',
      task: ORPHAN,
      pane: PANE,
    })
    expect(
      remainingCommitment(adopted.running, () => ({
        kind: 'unmeasured',
        why: 'no spend measured for this task',
      })),
    ).toBe(dollars(7))
  })

  it('does not adopt the same agent twice', () => {
    expect(commandKinds({ ...recovering, adopted: [ORPHAN] })).toEqual([])
  })
})

describe('recovering with nothing left to adopt', () => {
  const empty = run({ phase: 'recovering', queue: [next], readings: ROOM, claims: 2 })

  it('settles', () => {
    expect(phaseOf(empty)).toBe('settling')
  })

  it('commands nothing', () => {
    expect(decide(empty, NOW).commands).toEqual([])
  })

  /** `Settling` leads a lane that does not refill to its recap, which would drop the row. */
  it('keeps a row that cannot start yet', () => {
    const waits = { ...next, preconditions: [{ kind: 'after' as const, tasks: [taskId('elsewhere')] }] }
    expect(phaseOf({ ...empty, queue: [waits] })).toBe('dispatching')
  })
})

/* ------------------------------------------------------ escalating -- */

const open = (over: Partial<Escalation> = {}): Escalation => ({
  since: NOW,
  prompt: 'recover-unknown-state',
  asks: 1,
  malformed: 0,
  answers: [],
  ...over,
})

const escalating = (over: Partial<RunState> = {}): RunState =>
  run({
    phase: 'escalating',
    queue: [next],
    readings: ROOM,
    fault: faulted(NOBODY_MODELED),
    escalation: open(),
    ...over,
  })

describe('escalating, then stopped', () => {
  const stopped = { stopped: { at: NOW, by: { kind: 'human' as const, via: 'cli' as const } } }

  it('settles once nothing runs, answered or not', () => {
    for (const escalation of [null, open()]) {
      const decided = decide(escalating({ ...stopped, escalation }), NOW)
      expect(decided.phase).toBe('settling')
      expect(decided.events).toContainEqual({ at: NOW, kind: 'fault.cleared' })
    }
  })

  it('keeps escalating while work still runs', () => {
    const state = escalating({ ...stopped })
    const busy = { ...state, running: [{ task: next, pane: paneId('w1:p1'), startedAt: NOW } as unknown as RunState['running'][number]] }
    expect(decide(busy, NOW).phase).toBe('escalating')
  })
})

describe('escalating with no ask on record', () => {
  const fresh = escalating({ escalation: null })

  it('asks', () => {
    expect(prompts(fresh)).toEqual(['recover-unknown-state'])
  })

  it('stays escalating', () => {
    expect(phaseOf(fresh)).toBe('escalating')
  })
})

describe('escalating, waiting on her', () => {
  const waiting = escalating()

  it('stays escalating', () => {
    expect(phaseOf(waiting)).toBe('escalating')
  })

  it('does not ask again', () => {
    expect(decide(waiting, NOW).commands).toEqual([])
  })
})

describe('a recovery that came back', () => {
  const answered = escalating({
    escalation: open({
      answers: [
        {
          kind: 'recovered',
          at: NOW,
          commands: [{ kind: 'start-task', task: NEXT }],
          what: 'restarted the pane',
        },
      ],
    }),
  })

  it('goes back to dispatching', () => {
    expect(phaseOf(answered)).toBe('dispatching')
  })

  it('runs the commands she returned', () => {
    expect(decide(answered, NOW).commands).toEqual([{ kind: 'start-task', task: NEXT }])
  })

  it('clears the fault the recovery answered', () => {
    expect(eventKinds(answered)).toEqual(['fault.cleared'])
  })

  it('does not bounce straight back into degraded', () => {
    const moved = reduce(answered, {
      id: eventId('e10'),
      at: NOW,
      kind: 'fault.cleared',
    })
    expect(phaseOf({ ...moved, phase: 'dispatching', escalation: null })).toBe('dispatching')
  })
})

describe('two answers to one escalation', () => {
  const twice = escalating({
    escalation: open({
      answers: [
        {
          kind: 'recovered',
          at: NOW,
          commands: [{ kind: 'start-task', task: NEXT }],
          what: 'the first one',
        },
        { kind: 'stuck', at: NOW, why: 'the second one', needsHim: true },
      ],
    }),
  })

  it('lets the first valid one win', () => {
    expect(phaseOf(twice)).toBe('dispatching')
  })

  it('runs the first one commands', () => {
    expect(decide(twice, NOW).commands).toEqual([{ kind: 'start-task', task: NEXT }])
  })

  it('records the second as ignored', () => {
    expect(eventKinds(twice)).toEqual(['recovery.rejected', 'fault.cleared'])
  })

  it('says which answer was ignored', () => {
    const ignored = decide(twice, NOW).events[0]
    expect(ignored?.kind === 'recovery.rejected' ? ignored.detail : null).toContain('stuck')
  })

  it('records the ignoring as the core rule that ignored it', () => {
    const ignored = decide(twice, NOW).events[0]
    expect(ignored?.kind === 'recovery.rejected' ? ignored.origin.kind : null).toBe('core')
  })
})

describe('a proposal the daemon rejected', () => {
  const rejected = escalating({
    escalation: open({
      answers: [{ kind: 'rejected', at: NOW, detail: 'a command that does not validate' }],
    }),
  })

  it('is not an answer', () => {
    expect(phaseOf(rejected)).toBe('escalating')
  })
})

describe('a control file that would not parse', () => {
  const malformed: Fault = {
    kind: 'control-malformed',
    path: '/var/control/answer.json',
    detail: 'unexpected token',
  }

  const once = escalating({
    fault: faulted(malformed),
    escalation: open({ malformed: 1 }),
  })

  it('is re-asked', () => {
    expect(prompts(once)).toEqual(['recover-unknown-state'])
  })

  it('stays escalating while it re-asks', () => {
    expect(phaseOf(once)).toBe('escalating')
  })

  it('does not ask a third time once the re-ask is on record', () => {
    expect(
      decide({ ...once, escalation: open({ malformed: 1, asks: 2 }) }, NOW).commands,
    ).toEqual([])
  })

  it('reaches stuck on the second one rather than looping', () => {
    expect(phaseOf({ ...once, escalation: open({ malformed: 2, asks: 2 }) })).toBe('stuck')
  })

  it('counts a malformed control file against the open escalation', () => {
    const raised = reduce(escalating(), {
      id: eventId('e11'),
      at: NOW,
      kind: 'fault.raised',
      fault: malformed,
    })
    expect(raised.escalation?.malformed).toBe(1)
  })
})

describe('she could not recover', () => {
  const beaten = escalating({
    escalation: open({
      answers: [{ kind: 'stuck', at: NOW, why: 'this needs a code change', needsHim: true }],
    }),
  })

  it('goes stuck', () => {
    expect(phaseOf(beaten)).toBe('stuck')
  })

  it('commands nothing', () => {
    expect(decide(beaten, NOW).commands).toEqual([])
  })
})

/* ----------------------------------------------------------- stuck -- */

describe('stuck', () => {
  const dead = run({ phase: 'stuck', queue: [next], readings: ROOM })

  it('reports, and the recap leads with it', () => {
    expect(phaseOf(dead)).toBe('reporting')
  })

  it('retries nothing on the way there', () => {
    expect(decide(dead, NOW).commands).toEqual([])
  })
})

/* -------------------------------------------------------- properties -- */

describe('the four phases, as a property', () => {
  const aFault = fc.constantFrom<Fault>(
    LOCKED,
    NOBODY_MODELED,
    { kind: 'harness-unreachable', detail: 'socket refused' },
    { kind: 'append-failed', detail: 'ENOSPC' },
    { kind: 'credentials-locked', op: 'push' },
    { kind: 'budget-exceeded', task: ORPHAN, spent: dollars(13.84) },
    { kind: 'status-line-unparseable', panes: 4 },
    { kind: 'control-malformed', path: '/var/control/a.json', detail: 'bad json' },
  )

  const anAttemptCount = fc.integer({ min: 0, max: 12 })

  const aPhase = fc.constantFrom<Phase>('recovering', 'degraded', 'escalating', 'stuck')

  it('always names a phase the machine has', () => {
    fc.assert(
      fc.property(aPhase, aFault, anAttemptCount, (phase, fault, attempts) => {
        const state = run({
          phase,
          queue: [next],
          readings: ROOM,
          fault: faulted(fault, NOW, attempts),
        })
        expect(PHASES).toContain(decide(state, NOW).phase)
      }),
    )
  })

  it('never gives up on a known fault before its retries are spent', () => {
    fc.assert(
      fc.property(aFault, (fault) => {
        const state = run({
          phase: 'degraded',
          queue: [next],
          readings: ROOM,
          fault: faulted(fault, NOW, 0),
        })
        const escalated = decide(state, NOW).phase === 'escalating'
        expect(escalated).toBe(retriesNothing(fault))
      }),
    )
  })

  it('never publishes a recap from a degraded run', () => {
    fc.assert(
      fc.property(aFault, anAttemptCount, (fault, attempts) => {
        const state = run({
          phase: 'degraded',
          queue: [next],
          readings: ROOM,
          fault: faulted(fault, NOW, attempts),
        })
        expect(decide(state, NOW).commands.some((c) => c.kind === 'publish')).toBe(false)
      }),
    )
  })
})

const RETRIES_NOTHING: readonly Fault['kind'][] = [
  'credentials-locked',
  'budget-exceeded',
  'control-malformed',
  'unknown',
]

const retriesNothing = (fault: Fault): boolean => RETRIES_NOTHING.includes(fault.kind)

describe('a retry that is never counted never runs out', () => {
  const refusing: Fault = { kind: 'harness-unreachable', detail: 'socket refused' }

  const standing = (attempts: number, since: Instant): RunState => ({
    ...run({ phase: 'degraded', queue: [next], readings: ROOM }),
    fault: {
      fault: refusing,
      since,
      attempts: Array.from({ length: attempts }, (_, i) => ({
        at: instant(since + secs(i)),
        what: 'retried',
        result: 'refused',
      })),
    },
  })

  const later = instant(NOW + mins(5))

  it('counts the tick that waited the backoff out', () => {
    expect(decide(standing(0, NOW), later).events.map((e) => e.kind)).toContain('fault.retried')
  })

  it('counts nothing while it is still waiting', () => {
    const soon = instant(NOW + secs(1))
    expect(decide(standing(0, NOW), soon).events.map((e) => e.kind)).not.toContain(
      'fault.retried',
    )
  })

  it('holds for the backoff rather than spinning', () => {
    const soon = instant(NOW + secs(1))
    expect(decide(standing(0, NOW), soon).commands.map((c) => c.kind)).toContain('hold-until')
  })

  it('reaches the end of its budget rather than retrying for ever', () => {
    expect(decide(standing(6, NOW), later).phase).toBe('escalating')
  })

  it('numbers the attempt it just made', () => {
    const made = decide(standing(2, NOW), later).events.find((e) => e.kind === 'fault.retried')
    expect(made?.kind === 'fault.retried' ? made.attempt.what : null).toContain('3')
  })
})
