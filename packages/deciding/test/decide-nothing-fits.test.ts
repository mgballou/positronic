/**
 * **There is room, and no remaining row fits in it** — the rule, table by
 * table. the daemon's night test forces the state through
 * the daemon; this holds the edges a night cannot reach cheaply.
 */

import { describe, expect, it } from 'vitest'

import { RESEND_CAP, decide, nothingFitsNow } from '../src/decide.js'
import type { Event, EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { reduce } from '../src/reduce.js'
import type { Instant } from '../src/primitives.js'
import {
  agentName,
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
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

/** 01:00 in New York on 24 August 2026. The pane paints 5:00am, four hours on. */
const NOW: Instant = instant(Date.UTC(2026, 7, 24, 5, 0, 0))
const ROLL: Instant = instant(Date.UTC(2026, 7, 24, 9, 0, 0))

const SEED: RunSeed = {
  zone: ZONE,
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const PANE = paneId('wN:p1')

const reading = (spent: number, face = '5:00am'): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace(face),
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

/** Five points of room at $0.50 is $2.50; a fresh window is 85 points, $42.50. */
const TIGHT: readonly WindowReading[] = [reading(80)]

const row = (id: string, budget: number, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(budget),
  minutes: mins(35),
  lock: null,
  brief: 'queue/briefs/x.md',
  ...over,
})

const ART = row('art-runs-owe-a-guided-page', 8.5)
const LATE = row('late-sentinels-missed-the-plan', 7, {
  preconditions: [{ kind: 'after', tasks: [ART.id] }],
})

const standing = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  startedAt: instant(NOW - 3_600_000),
  readings: TIGHT,
  queue: [ART, LATE],
  ...over,
})

let seq = 0
const stamped = (draft: EventDraft): Event => {
  seq += 1
  const event: Event = { ...draft, id: eventId(String(seq).padStart(12, '0')) }
  return event
}

/** Fold a tick's events into the state, as the daemon does before the next one. */
const after = (state: RunState, drafts: readonly EventDraft[]): RunState =>
  drafts.reduce((s, d) => reduce(s, stamped(d)), state)

const promptWent = (state: RunState, landed: boolean): RunState =>
  reduce(
    state,
    stamped(
      landed
        ? {
            at: NOW,
            kind: 'prompt.sent',
            prompt: 'nothing-fits',
            to: agentName('the-assistant'),
            slots: {},
            origin: { kind: 'core', rule: ruleId('the-state-machine') },
            causedBy: null,
          }
        : {
            at: NOW,
            kind: 'prompt.undelivered',
            prompt: 'nothing-fits',
            to: agentName('the-assistant'),
            why: 'the pane was mid-turn',
          },
    ),
  )

const saidIn = (drafts: readonly EventDraft[]) =>
  drafts.flatMap((e) => (e.kind === 'run.nothing_fits' && e.by !== 'the-deadline' ? [e] : []))

const wakes = (state: RunState, now: Instant = NOW) =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

describe('the tick that finds it', () => {
  const decided = decide(standing(), NOW)
  const said = saidIn(decided.events)[0]

  it('says it', () => {
    expect(saidIn(decided.events)).toHaveLength(1)
  })

  it('wakes the assistant with it', () => {
    expect(decided.commands).toEqual([{ kind: 'wake', prompt: 'nothing-fits' }])
  })

  it('stays dispatching, because a revised row has to reach it next tick', () => {
    expect(decided.phase).toBe('dispatching')
  })

  it('still writes the refusals it found, ahead of the standstill they add up to', () => {
    const kinds = decided.events.map((e) => e.kind)
    expect(kinds).toEqual(['run.no_room', 'run.no_room', 'run.nothing_fits'])
  })

  it('carries the room, the cheapest ask and when the window rolls', () => {
    expect(said?.headroom).toBeCloseTo(2.5, 6)
    expect(said?.cheapest).toEqual({ task: ART.id, ask: 8.5 })
    expect(said?.rolls).toBe(ROLL)
  })

  /** The row waiting on another row is not refused for money, and is not listed. */
  it('lists only the rows the money refused', () => {
    expect(said?.rows).toEqual([{ task: ART.id, ask: 8.5 }])
  })

  it('names the rule that decided it', () => {
    expect(said?.origin).toEqual({ kind: 'core', rule: 'nothing-fits-is-said-once' })
  })
})

describe('the ticks after it', () => {
  const found = standing()
  const first = decide(found, NOW)
  const told = promptWent(after(found, first.events), true)

  it('write nothing, once the question has landed', () => {
    const later = decide(told, instant(NOW + 15_000))
    expect(later.events).toEqual([])
    expect(later.commands).toEqual([])
  })

  it('write nothing while the window moves under it', () => {
    const moved = { ...told, readings: [reading(82)] }
    expect(decide(moved, instant(NOW + 600_000)).events).toEqual([])
  })

  // a deadline that moves can turn the verdict without changing
  // the refused rows, their asks or the window, and that is not news.
  it('stays quiet when only the deadline changes the verdict', () => {
    const before = told.nothingFits
    const movedDeadline = { ...told, deadline: instant(NOW + mins(60)) }
    const after = nothingFitsNow(movedDeadline, NOW)

    expect(before).toMatchObject({ by: 'the-room', verdict: 'waits-for-the-roll' })
    expect(after).toMatchObject({ by: 'the-room', verdict: 'cutoff-comes-first' })
    expect(saidIn(decide(movedDeadline, NOW).events)).toEqual([])
  })

  it('put the question again when it did not land, without saying the standstill twice', () => {
    const unheard = promptWent(after(found, first.events), false)
    const again = decide(unheard, instant(NOW + 15_000))

    expect(again.commands).toEqual([{ kind: 'wake', prompt: 'nothing-fits' }])
    expect(again.events).toEqual([])
  })

  it('stop putting it at the resend cap', () => {
    let unheard = after(found, first.events)
    for (let i = 0; i < RESEND_CAP; i += 1) unheard = promptWent(unheard, false)
    expect(wakes(unheard)).toEqual([])
  })

  it('say it again when a row asks for something new', () => {
    const revised = { ...told, queue: [{ ...ART, budget: dollars(6) }, LATE] }
    expect(saidIn(decide(revised, NOW).events).map((e) => e.cheapest.ask)).toEqual([6])
  })

  it('say nothing new when the same rows are reordered', () => {
    const other = row('other', 9)
    const both = promptWent(after(standing({ queue: [ART, other] }), first.events), true)
    const withBoth = after(both, decide(both, NOW).events)
    const told2 = promptWent(withBoth, true)
    const reordered = { ...told2, queue: [other, ART] }

    expect(decide(reordered, NOW).events).toEqual([])
  })

  it('say it again in a window that has rolled', () => {
    const rolled = { ...told, readings: [reading(84, '10:00am')] }
    expect(saidIn(decide(rolled, instant(ROLL + 60_000)).events)).toHaveLength(1)
  })

  it('treat a reset read a minute apart as the same window', () => {
    const later = { ...told, readings: [reading(80, '5:01am')] }
    expect(decide(later, NOW).events).toEqual([])
  })

  it('are over once something starts', () => {
    const started = reduce(
      told,
      stamped({
        at: NOW,
        kind: 'task.started',
        task: ART.id,
        pane: paneId('wA:p1'),
        origin: { kind: 'core', rule: ruleId('the-state-machine') },
        causedBy: null,
      }),
    )
    expect(started.nothingFits).toBeNull()
    expect(started.asked['nothing-fits']).toBeUndefined()
  })
})

describe('what waiting would do', () => {
  const verdict = (state: RunState) => saidIn(decide(state, NOW).events)[0]?.verdict

  it('is the answer when a fresh window holds the row', () => {
    expect(verdict(standing())).toBe('waits-for-the-roll')
  })

  it('is not the answer when no window at this rate holds it', () => {
    expect(verdict(standing({ queue: [row('huge', 60)] }))).toBe('bigger-than-a-window')
  })

  it('is not the answer when the lane stops starting work before the roll', () => {
    const cutoff = instant(ROLL - 60_000)
    expect(verdict(standing({ deadline: cutoff }))).toBe('cutoff-comes-first')
  })

  it('is not the answer when the row could start at the roll and not finish in time', () => {
    const cutoff = instant(ROLL + mins(20))
    expect(verdict(standing({ deadline: cutoff }))).toBe('cutoff-comes-first')
  })

  // The cutoff verdict reads the row's plan, not its backstop.
  it('is the answer when the row plan finishes before the cutoff', () => {
    const cutoff = instant(ROLL + mins(20))
    const planned = [ART, LATE].map((t) => ({ ...t, planMinutes: mins(15) }))
    expect(verdict(standing({ deadline: cutoff, queue: planned }))).toBe('waits-for-the-roll')
  })

  it('reads the cheapest row, the first of them on a tie', () => {
    const a = row('a', 9)
    const b = row('b', 4)
    const c = row('c', 4)
    const said = saidIn(decide(standing({ queue: [a, b, c] }), NOW).events)[0]
    expect(said?.cheapest).toEqual({ task: b.id, ask: 4 })
  })
})

describe('the states that are not it', () => {
  it('is not a row waiting on the room a running task holds', () => {
    const gpu = row('running', 2)
    const state = standing({
      queue: [gpu, ART],
      running: [{ task: gpu, pane: paneId('wR:p1'), since: NOW }],
    })
    expect(saidIn(decide(state, NOW).events)).toEqual([])
  })

  it('is not a queue refused only for a lock', () => {
    const held = row('held', 1, { lock: lockId('gpu') })
    const state = standing({
      queue: [held],
      locks: [{ lock: lockId('gpu'), by: taskId('somebody-else') }],
    })
    expect(saidIn(decide(state, NOW).events)).toEqual([])
  })

  it('is not a window that cannot be read, which proceeds', () => {
    const decided = decide(standing({ readings: [] }), NOW)
    expect(saidIn(decided.events)).toEqual([])
    expect(decided.commands).toContainEqual({ kind: 'start-task', task: ART.id })
  })

  it('is not a window that is full, which holds', () => {
    const decided = decide(standing({ readings: [reading(90)] }), NOW)
    expect(decided.phase).toBe('holding')
    expect(saidIn(decided.events)).toEqual([])
  })

  it('is not a run that was stopped', () => {
    const stopped = standing({ stopped: { at: NOW, by: { kind: 'human', via: 'cli' } } })
    expect(saidIn(decide(stopped, NOW).events)).toEqual([])
  })

  /**
   * The money is checked first, so a row over both limits is refused as
   * `no-room` — and a roll does not start it, because the week is still spent.
   * Saying the room is short would name a reason that is not the reason.
   */
  it('is not a week spent past its cap', () => {
    const spent = standing({
      week: { percent: percent(100), from: PANE, readAt: NOW, resetAt: null },
    })
    expect(saidIn(decide(spent, NOW).events)).toEqual([])
  })

  it('is not a queue the deadline has closed', () => {
    const closing = standing({ deadline: instant(NOW + mins(10)) })
    expect(saidIn(decide(closing, NOW).events)).toEqual([])
  })
})

describe('the first tick of a run', () => {
  it('says it from Armed as well, so the refusal is written once', () => {
    const armed = standing({ phase: 'armed' })
    const decided = decide(armed, NOW)

    expect(decided.phase).toBe('dispatching')
    expect(saidIn(decided.events)).toHaveLength(1)
  })
})
