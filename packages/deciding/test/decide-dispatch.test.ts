import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { RECOVERY } from '../src/fault.js'
import { decide, nothingFitsNow } from '../src/decide.js'
import { ROLL_GRACE } from '../src/headroom.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  hours,
  instant,
  lockId,
  mins,
  paneId,
  percent,
  secs,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const ZONE = zone('America/New_York')

const NOW: Instant = instant(1_787_461_650_000)
const DEADLINE: Instant = instant(1_787_486_400_000)
const SOON: Instant = instant(1_787_464_800_000)
const RESET: Instant = instant(1_787_475_600_000)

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

const small = (n: number): Task => ({
  id: taskId(`small-${n}`),
  budget: dollars(6),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/x.md',
})

/**
 * Three cheap tasks, one lock, nothing holding it yet. The shape of the noon
 * run of 29 August: every task in the lane carried the same lock, the lane
 * carried a cap of three, and the log holds three `lock.taken` lines on that
 * lock at the same millisecond.
 */
const sharing = (n: number): Task => ({
  id: taskId(`sharing-${n}`),
  budget: dollars(2),
  minutes: mins(30),
  lock: GPU,
  brief: 'queue/briefs/x.md',
})

const PANE = paneId('wG:p1')
const FIVE_AM = clockFace('5:00am')

const reading = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: FIVE_AM,
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

const ROOM: readonly WindowReading[] = [reading(42)]
const FULL: readonly WindowReading[] = [reading(87)]

const run = (over: Partial<RunState>): RunState => ({ ...EMPTY_RUN_STATE(SEED), ...over })

const runningGauntlet: RunState['running'] = [
  { task: gauntlet, pane: PANE, since: instant(1_787_458_020_000) },
]

const starts = (state: RunState, now: Instant = NOW): readonly string[] =>
  decide(state, now)
    .commands.filter((c) => c.kind === 'start-task')
    .map((c) => String(c.task))

describe('idle', () => {
  const idle = run({ phase: 'idle', queue: [plinth], readings: ROOM })

  it('commands nothing', () => {
    expect(decide(idle, NOW).commands).toEqual([])
  })

  it('records nothing', () => {
    expect(decide(idle, NOW).events).toEqual([])
  })
})

describe('armed', () => {
  it('wakes with queue-empty when the queue holds nothing', () => {
    // F-47 — only a lane that refills asks, and `refill` defaults off.
    const state = run({ phase: 'armed', queue: [], readings: ROOM, refill: true })
    expect(decide(state, NOW).commands).toEqual([{ kind: 'wake', prompt: 'queue-empty' }])
  })

  it('wakes with queue-empty when every task has already started', () => {
    const state = run({
      phase: 'armed',
      queue: [plinth],
      started: [PLINTH],
      readings: ROOM,
      refill: true,
    })
    expect(decide(state, NOW).commands).toEqual([{ kind: 'wake', prompt: 'queue-empty' }])
  })

  it('holds until the reset when the window is full', () => {
    const state = run({ phase: 'armed', queue: [plinth], readings: FULL })
    expect(decide(state, NOW).commands).toEqual([
      { kind: 'hold-until', at: RESET, why: 'window-full' },
      { kind: 'wake', prompt: 'window-exhausted' },
    ])
  })

  it('starts what fits when there is room', () => {
    const state = run({ phase: 'armed', queue: [plinth], readings: ROOM })
    expect(starts(state)).toEqual([PLINTH])
  })

  it('starts when the window cannot be read at all', () => {
    const state = run({ phase: 'armed', queue: [plinth], readings: [] })
    expect(starts(state)).toEqual([PLINTH])
  })
})

describe('dispatching, and the window', () => {
  const full = run({ phase: 'dispatching', queue: [plinth], readings: FULL })
  const unread = run({ phase: 'dispatching', queue: [style], readings: [] })

  it('holds until the reset when the window is full', () => {
    expect(decide(full, NOW).commands.find((c) => c.kind === 'hold-until')?.at).toBe(RESET)
  })

  it('wakes with window-exhausted when the window is full', () => {
    expect(decide(full, NOW).commands.find((c) => c.kind === 'wake')?.prompt).toBe(
      'window-exhausted',
    )
  })

  it('starts nothing while the window is full', () => {
    expect(starts(full)).toEqual([])
  })

  it('proceeds on a window it could not read', () => {
    expect(starts(unread)).toEqual([STYLE])
  })

  it('holds nothing on a window it could not read', () => {
    expect(decide(unread, NOW).commands.some((c) => c.kind === 'hold-until')).toBe(false)
  })
})

describe('dispatching, and what is already spent', () => {
  const reserved = run({
    phase: 'dispatching',
    queue: [gauntlet, plinth],
    started: [GAUNTLET],
    running: runningGauntlet,
    locks: [{ lock: GPU, by: GAUNTLET }],
    readings: ROOM,
  })

  it('refuses a task the running commitment has already spent the room on', () => {
    expect(starts(reserved)).toEqual([])
  })

  it('starts the same task once nothing is running', () => {
    const state = run({ phase: 'dispatching', queue: [plinth], readings: ROOM })
    expect(starts(state)).toEqual([PLINTH])
  })

  it('reserves each task it starts against the next one considered', () => {
    const state = run({
      phase: 'dispatching',
      queue: [small(1), small(2), small(3)],
      readings: ROOM,
    })
    expect(starts(state)).toEqual(['small-1', 'small-2'])
  })
})

const lockHeld = run({
  phase: 'dispatching',
  queue: [gauntlet, style],
  started: [GAUNTLET],
  running: runningGauntlet,
  locks: [{ lock: GPU, by: GAUNTLET }],
  readings: ROOM,
})

const refusalIn = (state: RunState) => {
  const [first] = decide(state, NOW).events
  return first?.kind === 'run.no_room' ? first : null
}

describe('dispatching, and the refusal that is always logged', () => {
  it('starts nothing while the lock is held', () => {
    expect(starts(lockHeld)).toEqual([])
  })

  it('records one refusal', () => {
    expect(decide(lockHeld, NOW).events.map((e) => e.kind)).toEqual(['run.no_room'])
  })

  it('names the task it refused', () => {
    expect(String(refusalIn(lockHeld)?.task)).toBe(STYLE)
  })

  it('carries the headroom it read', () => {
    expect(refusalIn(lockHeld)?.headroom.kind).toBe('room')
  })

  it('carries the commitment already outstanding', () => {
    expect(refusalIn(lockHeld)?.committed).toBe(40)
  })

  it('carries the shortfall the arithmetic leaves', () => {
    expect(refusalIn(lockHeld)?.shortfall).toBe(14)
  })

  it('names the lock as the refusal, which the shortfall alone cannot say', () => {
    expect(refusalIn(lockHeld)?.why).toBe('lock-held')
  })

  it('stamps the refusal with the instant it was decided', () => {
    expect(refusalIn(lockHeld)?.at).toBe(NOW)
  })

  it('records the core as the origin of the refusal', () => {
    expect(refusalIn(lockHeld)?.origin.kind).toBe('core')
  })

  it('mints no event id of its own', () => {
    expect(Object.hasOwn(decide(lockHeld, NOW).events[0] ?? {}, 'id')).toBe(false)
  })

  /**
   * The refusal this event still lost. `runnable` answers `lock-held` with the
   * lock and the holder on it, `refusalFor` kept the `why` and dropped both,
   * and so four tasks refused on the `atlas` lock at 12:2x on 28 August named
   * neither the agent holding it nor anything about what that agent was doing
   * — while it sat on a confirmation dialog nobody had been told about.
   */
  it('names the task holding the lock', () => {
    expect(String(refusalIn(lockHeld)?.holder?.task)).toBe(GAUNTLET)
  })

  it('names the lock that is held', () => {
    expect(String(refusalIn(lockHeld)?.holder?.lock)).toBe('gpu')
  })

  it('reports no signal from a holder that has never sent one', () => {
    expect(refusalIn(lockHeld)?.holder?.lastSignal).toBeNull()
  })

  it("carries the holder's newest signal, which is how stale it reads", () => {
    const heard = run({
      phase: 'dispatching',
      queue: [gauntlet, style],
      started: [GAUNTLET],
      running: runningGauntlet,
      locks: [{ lock: GPU, by: GAUNTLET }],
      readings: ROOM,
      signals: [
        {
          task: GAUNTLET,
          signals: [
            { kind: 'went-working', at: instant(NOW - mins(90)) },
            { kind: 'pane-painted', at: instant(NOW - mins(60)) },
          ],
        },
      ],
    })
    expect(refusalIn(heard)?.holder?.lastSignal).toEqual({
      kind: 'pane-painted',
      at: instant(NOW - mins(60)),
    })
  })

  /** A holder is what another task did to this one. Money is not another task. */
  it('leaves the holder empty on a refusal no lock caused', () => {
    const capped = run({
      phase: 'dispatching',
      queue: [gauntlet, plinth],
      started: [GAUNTLET],
      running: runningGauntlet,
      concurrency: 1,
      readings: [],
    })
    const [first] = decide(capped, NOW).events
    expect(first?.kind === 'run.no_room' && first.holder).toBeNull()
  })
})

describe('dispatching, and one lock wanted by three tasks in the same tick', () => {
  /**
   * **The lock a tick could grant more than once.**
   *
   * `startWhatFits` threaded the money and the head count forward as it
   * started tasks — `committed` and `running` both grow inside the loop — and
   * passed `state.locks` to every candidate unchanged. So a lock free at the
   * top of the pass stayed free for the whole pass, and `concurrency` was the
   * only thing bounding how many tasks took it.
   *
   * It is right across ticks and wrong within one: the run of 2026-08-29-noon
   * refused 232 later arrivals with `lock-held` and still started three agents
   * on the same lock at 16:15:04Z, all of them editing one repository at once.
   */
  const contending = run({
    phase: 'dispatching',
    queue: [sharing(1), sharing(2), sharing(3)],
    readings: ROOM,
  })

  it('grants a free lock to exactly one task', () => {
    expect(starts(contending)).toEqual(['sharing-1'])
  })

  it('refuses the other two rather than passing them over in silence', () => {
    expect(decide(contending, NOW).events.map((e) => e.kind)).toEqual([
      'run.no_room',
      'run.no_room',
    ])
  })

  it('names the lock as the refusal, not the cap and not the money', () => {
    const whys = decide(contending, NOW).events.map((e) =>
      e.kind === 'run.no_room' ? e.why : null,
    )
    expect(whys).toEqual(['lock-held', 'lock-held'])
  })

  it('still starts a second task that wants no lock', () => {
    const state = run({
      phase: 'dispatching',
      queue: [sharing(1), sharing(2), plinth],
      readings: ROOM,
    })
    expect(starts(state)).toEqual(['sharing-1', PLINTH])
  })

  it('grants the lock again on a later tick, once it is released', () => {
    const state = run({
      phase: 'dispatching',
      queue: [sharing(1), sharing(2)],
      started: [taskId('sharing-1')],
      readings: ROOM,
    })
    expect(starts(state)).toEqual(['sharing-2'])
  })
})

describe('dispatching, and the deadline', () => {
  const late = run({ phase: 'dispatching', queue: [style], deadline: SOON, readings: [] })

  it('starts a task that finishes before the deadline', () => {
    const state = run({ phase: 'dispatching', queue: [style], readings: [] })
    expect(starts(state)).toEqual([STYLE])
  })

  it('starts a task that lands exactly on the deadline', () => {
    const state = run({
      phase: 'dispatching',
      queue: [style],
      deadline: instant(NOW + mins(120)),
      readings: [],
    })
    expect(starts(state)).toEqual([STYLE])
  })

  it('refuses a task that would run past the deadline', () => {
    expect(starts(late)).toEqual([])
  })

  // deadline fit reads the row's plan; `minutes` stays the backstop.
  it('starts when the plan fits even though the runtime backstop does not', () => {
    const planned = { ...style, minutes: mins(240), planMinutes: mins(45) }
    const state = run({ phase: 'dispatching', queue: [planned], deadline: instant(NOW + mins(60)), readings: [] })
    expect(starts(state)).toEqual([STYLE])
  })

  it('uses the runtime backstop when the row has no plan', () => {
    const state = run({ phase: 'dispatching', queue: [style], deadline: instant(NOW + mins(60)), readings: [] })
    expect(starts(state)).toEqual([])
  })

  it('refuses when the plan runs past the deadline', () => {
    const planned = { ...style, minutes: mins(45), planMinutes: mins(120) }
    const state = run({ phase: 'dispatching', queue: [planned], deadline: instant(NOW + mins(60)), readings: [] })
    expect(starts(state)).toEqual([])
  })

  // the queue the deadline closes is the queue `refusalFor` refuses.
  it('keeps the queue open while a row plan still fits before the deadline', () => {
    const planned = { ...style, minutes: mins(240), planMinutes: mins(45) }
    const state = run({ phase: 'dispatching', queue: [planned], deadline: instant(NOW + mins(60)), readings: [] })
    expect(decide(state, NOW).phase).toBe('dispatching')
  })

  it('says each row needs its plan when the deadline refuses it', () => {
    const planned = { ...style, minutes: mins(45), planMinutes: mins(120) }
    const state = run({ phase: 'dispatching', queue: [planned], deadline: instant(NOW + mins(60)), readings: [] })
    expect(nothingFitsNow(state, NOW)).toMatchObject({ by: 'the-deadline', shortest: { task: STYLE, needs: mins(120) } })
  })

  it('does not settle a full lane whose waiting row plan still fits', () => {
    const planned = { ...plinth, minutes: mins(240), planMinutes: mins(45) }
    const state = run({
      phase: 'dispatching',
      concurrency: 1,
      running: runningGauntlet,
      queue: [gauntlet, planned],
      deadline: instant(NOW + mins(60)),
      readings: [],
    })
    expect(decide(state, NOW).phase).toBe('dispatching')
    expect(decide({ ...state, queue: [gauntlet, { ...planned, planMinutes: mins(90) }] }, NOW).phase).toBe('settling')
  })

  it('names the row with the shortest plan as the shortest', () => {
    const longPlan = { ...style, minutes: mins(30), planMinutes: mins(120) }
    const shortPlan = { ...plinth, minutes: mins(90), planMinutes: mins(100) }
    const state = run({ phase: 'dispatching', queue: [longPlan, shortPlan], deadline: instant(NOW + mins(60)), readings: [] })
    expect(nothingFitsNow(state, NOW)).toMatchObject({ by: 'the-deadline', shortest: { task: PLINTH, needs: mins(100) } })
  })

  /**
   * A seat free and nothing else to start is the cutoff's standstill, so the
   * refusal has `run.nothing_fits` beside it on the tick that finds it.
   */
  it('logs the deadline refusal as a refusal like any other', () => {
    expect(decide(late, NOW).events.map((e) => e.kind)).toEqual([
      'run.no_room',
      'run.nothing_fits',
    ])
  })

  /**
   * The refusal the log used to lose. `refusalFor` named the deadline and
   * `startWhatFits` kept only the arithmetic, so this event read *shortfall 0*
   * — money saying there was room — beside a task that was refused for the
   * clock. 4,732 of the 8,560 refusals on the midnight run of 26 August had
   * that shape.
   */
  it('names the deadline as the refusal rather than reporting a shortfall', () => {
    const [first] = decide(late, NOW).events
    expect(first?.kind === 'run.no_room' && first.why).toBe('past-the-deadline')
  })

  it('keeps the arithmetic beside the name, so both causes are readable', () => {
    const [first] = decide(late, NOW).events
    expect(first?.kind === 'run.no_room' && first.shortfall).toBe(0)
  })
})

describe('dispatching, and the concurrency cap', () => {
  const capped = run({
    phase: 'dispatching',
    queue: [gauntlet, plinth],
    started: [GAUNTLET],
    running: runningGauntlet,
    concurrency: 1,
    readings: [],
  })

  it('starts nothing once the cap is reached', () => {
    expect(starts(capped)).toEqual([])
  })

  it('logs the capped task as a refusal', () => {
    expect(decide(capped, NOW).events.map((e) => e.kind)).toEqual(['run.no_room'])
  })

  it('names the cap as the refusal', () => {
    const [first] = decide(capped, NOW).events
    expect(first?.kind === 'run.no_room' && first.why).toBe('at-the-lane-cap')
  })
})

describe('dispatching, and a task that has had its turn', () => {
  const alreadyStarted = run({
    phase: 'dispatching',
    queue: [plinth],
    started: [PLINTH],
    readings: ROOM,
  })

  it('never starts a task that already started', () => {
    expect(alreadyStarted.started).toEqual([PLINTH])
  })

  it('commands nothing for a task that already started', () => {
    expect(decide(alreadyStarted, NOW).commands).toEqual([])
  })

  it('never considers a task that already started', () => {
    expect(decide(alreadyStarted, NOW).events).toEqual([])
  })

  it('never starts a task whose sentinel is on disk', () => {
    const state = run({
      phase: 'dispatching',
      queue: [plinth],
      started: [PLINTH],
      sentinels: [{ task: PLINTH, seenAt: NOW }],
      readings: ROOM,
    })
    expect(decide(state, NOW).commands).toEqual([])
  })
})

describe('dispatching, and a task that will never write a sentinel', () => {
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
    phase: 'dispatching',
    queue: [stalled],
    started: [stalled.id],
    running: [{ task: stalled, pane: paneId('wX:p1'), since: STARTED_AT }],
    signals: [{ task: stalled.id, signals: [{ kind: 'file-changed', at: LAST_SIGNAL }] }],
    deadline: instant(1_788_081_600_000),
  })

  it('abandons it once the backstop has passed and nothing has moved', () => {
    expect(decide(stuck, PAST_BACKSTOP).commands).toEqual([
      { kind: 'abandon', task: stalled.id, why: 'no-signal-past-backstop' },
    ])
  })

  it('leaves it alone while a signal is still moving', () => {
    expect(decide(stuck, LAST_SIGNAL).commands).toEqual([])
  })

  it('requeues it nowhere', () => {
    expect(decide(stuck, PAST_BACKSTOP).commands.some((c) => c.kind === 'requeue')).toBe(false)
  })
})

describe('dispatching, as a property', () => {
  const someTasks = fc
    .array(fc.integer({ min: 1, max: 50 }), { maxLength: 8 })
    .map((budgets): readonly Task[] =>
      budgets.map((b, i) => ({
        id: taskId(`t${i}`),
        budget: dollars(b),
        minutes: mins(30),
        lock: null,
        brief: 'queue/briefs/x.md',
      })),
    )

  const aCap = fc.integer({ min: 1, max: 5 })

  it('accounts for every task it could start exactly once', () => {
    fc.assert(
      fc.property(someTasks, aCap, (queue, concurrency) => {
        const out = decide(run({ phase: 'dispatching', queue, concurrency }), NOW)
        const started = out.commands.filter((c) => c.kind === 'start-task').length
        expect(started + out.events.length).toBe(queue.length)
      }),
    )
  })

  it('never starts more than the cap allows', () => {
    fc.assert(
      fc.property(someTasks, aCap, (queue, concurrency) => {
        const out = decide(run({ phase: 'dispatching', queue, concurrency }), NOW)
        expect(out.commands.filter((c) => c.kind === 'start-task').length).toBeLessThanOrEqual(
          concurrency,
        )
      }),
    )
  })

  /**
   * The invariant the noon run broke. Stated over the whole pass rather than
   * over one pair, because the bug was not a missing case — it was a resource
   * checked against the state it had at the top of the tick.
   */
  it('never grants one lock to two tasks in the same tick', () => {
    const locked = fc
      .array(fc.option(fc.constantFrom('a', 'b', 'c'), { nil: null }), { maxLength: 8 })
      .map((locks): readonly Task[] =>
        locks.map((l, i) => ({
          id: taskId(`t${i}`),
          budget: dollars(1),
          minutes: mins(30),
          lock: l === null ? null : lockId(l),
          brief: 'queue/briefs/x.md',
        })),
      )

    fc.assert(
      fc.property(locked, aCap, (queue, concurrency) => {
        const out = decide(run({ phase: 'dispatching', queue, concurrency }), NOW)
        const taken = out.commands
          .filter((c) => c.kind === 'start-task')
          .map((c) => queue.find((t) => t.id === c.task)?.lock)
          .filter((l) => l !== null && l !== undefined)
        expect(new Set(taken).size).toBe(taken.length)
      }),
    )
  })

  it('gives the same answer twice for the same state', () => {
    fc.assert(
      fc.property(someTasks, aCap, (queue, concurrency) => {
        const state = run({ phase: 'dispatching', queue, concurrency })
        expect(decide(state, NOW)).toEqual(decide(state, NOW))
      }),
    )
  })
})

const absent = (pane: string): WindowReading => ({ kind: 'absent', source: paneId(pane) })

describe('a status bar this build can no longer read', () => {
  const working = {
    id: taskId('a-task-that-is-running'),
    budget: dollars(5),
    minutes: mins(40),
    lock: null,
    brief: 'queue/briefs/x.md',
  }

  /** Started before every reset below, so it runs across each roll. */
  const blind = (): RunState =>
    run({
      phase: 'dispatching',
      queue: [working],
      started: [working.id],
      running: [{ task: working, pane: paneId('wA:p1'), since: instant(NOW - mins(30)) }],
      readings: [absent('wA:p1'), absent('wB:p1')],
    })

  it('raises a fault rather than dispatching on unknown', () => {
    expect(decide(blind(), NOW).events.map((e) => e.kind)).toContain('fault.raised')
  })

  it('names the status line as the thing that changed', () => {
    const raised = decide(blind(), NOW).events.find((e) => e.kind === 'fault.raised')
    expect(raised?.kind === 'fault.raised' ? raised.fault.kind : null).toBe(
      'status-line-unparseable',
    )
  })

  it('counts the panes it could not read', () => {
    const raised = decide(blind(), NOW).events.find((e) => e.kind === 'fault.raised')
    expect(
      raised?.kind === 'fault.raised' && raised.fault.kind === 'status-line-unparseable'
        ? raised.fault.panes
        : null,
    ).toBe(2)
  })

  it('degrades, which is what escalates it', () => {
    expect(decide(blind(), NOW).phase).toBe('degraded')
  })

  it('retries before escalating, because a window roll blanks every pane for a while', () => {
    expect(RECOVERY['status-line-unparseable'].kind).toBe('retry-then-escalate')
  })

  it('says nothing when no pane is running, because there is nothing to be blind about', () => {
    const idle = { ...blind(), running: [], started: [] }
    expect(decide(idle, NOW).events.map((e) => e.kind)).not.toContain('fault.raised')
  })

  /**
   * 14 September: the 5:00 AM reset passed and no agent spoke for 2 minutes 40
   * seconds. The run had read the 5:00am face before the roll.
   */
  it('says nothing inside the grace after a reset the run read', () => {
    const rolled = { ...blind(), windowReset: instant(NOW - mins(2) - secs(40)) }
    expect(decide(rolled, NOW).events.map((e) => e.kind)).not.toContain('fault.raised')
  })

  it('keeps dispatching through a roll, because unknown proceeds', () => {
    const rolled = { ...blind(), windowReset: instant(NOW - mins(1)) }
    expect(decide(rolled, NOW).phase).toBe('dispatching')
  })

  it('raises it once the grace is over and the bar is still blank', () => {
    const long = { ...blind(), windowReset: instant(NOW - ROLL_GRACE - secs(1)) }
    expect(decide(long, NOW).events.map((e) => e.kind)).toContain('fault.raised')
  })

  /**
   * The longest blank bar at a roll in sixteen measured rolls, 6 to 14
   * September, was 2 minutes 45 seconds. A bar blank for six minutes is past
   * anything a roll has done, so it is raised and its retries start.
   */
  it('raises a bar still blank six minutes after the roll', () => {
    const long = { ...blind(), windowReset: instant(NOW - mins(6)) }
    expect(decide(long, NOW).events.map((e) => e.kind)).toContain('fault.raised')
  })

  it('raises it when the reset the run read is still ahead', () => {
    const early = { ...blind(), windowReset: instant(NOW + mins(90)) }
    expect(decide(early, NOW).events.map((e) => e.kind)).toContain('fault.raised')
  })

  it('says nothing when a reading parsed and was merely stale', () => {
    const stale = {
      ...blind(),
      readings: [
        {
          kind: 'reading' as const,
          percent: percent(42),
          resetFace: clockFace('12:00am'),
          readAt: NOW,
          source: paneId('wA:p1'),
          paneState: 'idle' as const,
        },
      ],
    }
    expect(decide(stale, NOW).events.map((e) => e.kind)).not.toContain('fault.raised')
  })
})

const recap: Task = {
  id: taskId('zai-recap-test-section'),
  budget: dollars(3),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/zai-recap-test-section.md',
  agent: { kind: 'claude', model: 'glm-5.3', pool: 'zai' },
}

/**
 * `2026-09-25-midnight`. The window reset at 4:30 AM and no Claude row ran
 * across it: the one row running was `zai-recap-test-section` in the `zai`
 * pool, started at 1:43 AM, and a Z.ai pane never paints a Claude `5h`
 * segment. `status-line-unparseable` raised at 4:35:08, retried eight times
 * and escalated to `recover-unknown-state` at 4:38:10.
 */
describe('a roll no Claude agent was running through — 25 September', () => {
  const BLANK: readonly WindowReading[] = [absent('wA:p1'), absent('w14T:p1')]
  const ROLLED = instant(NOW - mins(5) - secs(8))

  const glm = (): RunState =>
    run({
      phase: 'dispatching',
      queue: [recap],
      started: [recap.id],
      running: [
        { task: recap, pane: paneId('w14T:p1'), since: instant(NOW - hours(3)), pool: 'zai' },
      ],
      readings: BLANK,
      windowReset: ROLLED,
    })

  it('raises nothing when only a zai row is running', () => {
    expect(decide(glm(), NOW).events.map((e) => e.kind)).not.toContain('fault.raised')
  })

  it('raises nothing an hour on, while still only the zai row runs', () => {
    const d = decide(glm(), instant(NOW + hours(1)))
    expect(d.events.map((e) => e.kind)).not.toContain('fault.raised')
    expect(d.phase).toBe('dispatching')
  })

  it('reads the pool a row started on, not the runner it runs', () => {
    const unnamed = { ...glm(), running: glm().running.map(({ pool: _, ...r }) => r) }
    expect(decide(unnamed, NOW).events.map((e) => e.kind)).not.toContain('fault.raised')
  })

  it('clears a standing fault once only the zai row is left', () => {
    const standing: RunState = {
      ...glm(),
      phase: 'degraded',
      fault: {
        fault: { kind: 'status-line-unparseable', panes: 2 },
        since: NOW,
        attempts: [],
      },
    }
    expect(decide(standing, instant(NOW + secs(20))).events.map((e) => e.kind)).toEqual([
      'fault.cleared',
    ])
  })

  describe('with nothing running', () => {
    const idle = (): RunState =>
      run({ phase: 'dispatching', queue: [plinth], readings: BLANK, windowReset: ROLLED })

    it('dispatches a task', () => {
      expect(starts(idle(), instant(NOW + hours(1)))).toEqual([PLINTH])
    })

    /** `SEED` is 85% at $0.39 a point, so a fresh window holds $33.15. */
    it('sizes it against a fresh window rather than proceeding blind', () => {
      const big = run({
        phase: 'dispatching',
        queue: [gauntlet],
        readings: BLANK,
        windowReset: ROLLED,
      })
      expect(starts(big, instant(NOW + hours(1)))).toEqual([])
    })
  })

  describe('once that task has started', () => {
    const at = instant(NOW + hours(1))
    const started = (since: Instant): RunState =>
      run({
        phase: 'dispatching',
        queue: [plinth],
        started: [PLINTH],
        running: [{ task: plinth, pane: PANE, since }],
        readings: [...BLANK, absent(String(PANE))],
        windowReset: ROLLED,
      })

    it('gives its pane the grace to paint', () => {
      const d = decide(started(instant(at - mins(4))), at)
      expect(d.events.map((e) => e.kind)).not.toContain('fault.raised')
    })

    it('raises a bar still blank ROLL_GRACE after it started', () => {
      const d = decide(started(instant(at - ROLL_GRACE - secs(1))), at)
      expect(d.events.map((e) => e.kind)).toContain('fault.raised')
    })
  })
})

/**
 * **The fault, once it stands.** `observe` appends a fresh `window.read` every
 * tick, so `degraded` is handed a new reading of every pane and asks the same
 * question `dispatching` raised the fault on. A pane that paints again clears
 * it; a bar that stays blank spends the budget and escalates.
 */
describe('a status bar that could not be read, re-read', () => {
  const BLANK: readonly WindowReading[] = [absent('wA:p1'), absent('wB:p1')]

  const working: Task = {
    id: taskId('a-task-that-is-running'),
    budget: dollars(5),
    minutes: mins(40),
    lock: null,
    brief: 'queue/briefs/x.md',
  }

  const budget = (): number => {
    const r = RECOVERY['status-line-unparseable']
    if (r.kind === 'escalate') throw new Error('it escalates on sight')
    return r.upTo
  }

  const standing = (readings: readonly WindowReading[], attempts = 0): RunState =>
    run({
      phase: 'degraded',
      queue: [working],
      started: [working.id],
      running: [{ task: working, pane: paneId('wA:p1'), since: NOW }],
      readings,
      fault: {
        fault: { kind: 'status-line-unparseable', panes: 2 },
        since: NOW,
        attempts: Array.from({ length: attempts }, (_, i) => ({
          at: instant(NOW + secs(15) * (i + 1)),
          what: 're-tested the condition',
          result: 'the condition still held',
        })),
      },
    })

  const LATER = instant(NOW + secs(20))

  it('clears the moment a pane paints again', () => {
    const d = decide(standing(ROOM), LATER)
    expect(d.phase).toBe('dispatching')
    expect(d.events.map((e) => e.kind)).toEqual(['fault.cleared'])
  })

  it('clears inside a backoff rather than waiting it out', () => {
    const d = decide(standing(ROOM), instant(NOW + secs(5)))
    expect(d.events.map((e) => e.kind)).toEqual(['fault.cleared'])
    expect(d.commands.map((c) => c.kind)).not.toContain('hold-until')
  })

  it('clears when nothing is running, because nothing is working blind', () => {
    const idle = { ...standing(BLANK), running: [] }
    expect(decide(idle, LATER).events.map((e) => e.kind)).toEqual(['fault.cleared'])
  })

  it('retries while every pane is still blank, and says it looked', () => {
    const d = decide(standing(BLANK), LATER)
    expect(d.phase).toBe('degraded')

    const retried = d.events.find((e) => e.kind === 'fault.retried')
    expect(retried?.kind === 'fault.retried' ? retried.attempt.what : null).toContain(
      're-tested the condition',
    )
  })

  it('escalates once the budget is spent and the bar is still blank', () => {
    const late = instant(NOW + secs(15) * (budget() + 1))
    expect(decide(standing(BLANK, budget()), late).phase).toBe('escalating')
  })

  /** The re-read runs before the budget is consulted, so a late recovery still counts. */
  it('clears even on the tick the budget would have run out', () => {
    const late = instant(NOW + secs(15) * (budget() + 1))
    expect(decide(standing(ROOM, budget()), late).events.map((e) => e.kind)).toEqual([
      'fault.cleared',
    ])
  })
})
