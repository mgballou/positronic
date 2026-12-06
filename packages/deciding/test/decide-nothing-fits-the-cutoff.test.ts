/**
 * **A seat is free, and no row that could take it finishes before the cutoff**
 * — the rule, table by table. the daemon's night test
 * runs the evening push through the daemon; this holds the edges beside it.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Event, EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { reduce } from '../src/reduce.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

/** 22:30 in New York on 25 September 2026, half an hour before the cutoff. */
const NOW: Instant = instant(Date.UTC(2026, 8, 26, 2, 30, 0))
const CUTOFF: Instant = instant(NOW + mins(30))

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: CUTOFF,
  concurrency: 2,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const PANE = paneId('wN:p1')

const reading = (spent: number): WindowReading => ({
  kind: 'reading',
  percent: percent(spent),
  resetFace: clockFace('1:00am'),
  readAt: NOW,
  source: PANE,
  paneState: 'working',
})

/** Twenty points spent against 85: the room is never the reason here. */
const ROOMY: readonly WindowReading[] = [reading(20)]

const row = (id: string, minutes: number, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(2),
  minutes: mins(minutes),
  lock: null,
  brief: 'queue/briefs/x.md',
  ...over,
})

const LONG = row('dm-open-branch-prs', 90)
const LONGER = row('ba-match-telemetry', 120)

const standing = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  startedAt: instant(NOW - 3 * 3_600_000),
  readings: ROOMY,
  queue: [LONG, LONGER],
  ...over,
})

let seq = 0
const after = (state: RunState, drafts: readonly EventDraft[]): RunState =>
  drafts.reduce((s, d) => {
    seq += 1
    const event: Event = { ...d, id: eventId(String(seq).padStart(12, '0')) }
    return reduce(s, event)
  }, state)

const saidIn = (drafts: readonly EventDraft[]) =>
  drafts.flatMap((e) => (e.kind === 'run.nothing_fits' && e.by === 'the-deadline' ? [e] : []))

const wakes = (state: RunState, now: Instant = NOW) =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

describe('a seat free and every row too long for the time left', () => {
  it('wakes the assistant with nothing-fits', () => {
    expect(wakes(standing())).toEqual(['nothing-fits'])
  })

  it('says the time left, the shortest estimate and every row the cutoff refused', () => {
    const [said] = saidIn(decide(standing(), NOW).events)

    expect(said?.left).toBe(mins(30))
    expect(said?.shortest).toEqual({ task: LONG.id, needs: mins(90) })
    expect(said?.rows).toEqual([
      { task: LONG.id, needs: mins(90) },
      { task: LONGER.id, needs: mins(120) },
    ])
    expect(said?.closing).toBe(true)
  })

  it('writes the refusals beside it, so the log still says why each row waited', () => {
    const kinds = decide(standing(), NOW).events.map((e) => e.kind)
    expect(kinds).toEqual(['run.no_room', 'run.no_room', 'run.nothing_fits'])
  })

  it('says nothing more on the ticks after, though the time left shrinks', () => {
    const first = decide(standing(), NOW)
    const later = instant(NOW + mins(5))
    const next = decide(after(standing(), first.events), later)

    expect(saidIn(next.events)).toEqual([])
    expect(next.events).toEqual([])
  })

  it('says it again when a row joins that does not fit either', () => {
    const first = decide(standing(), NOW)
    const grown = { ...after(standing(), first.events), queue: [LONG, LONGER, row('late', 60)] }

    expect(saidIn(decide(grown, NOW).events)).toHaveLength(1)
  })
})

describe('the states it is not', () => {
  it('is not said with no cutoff at all', () => {
    expect(saidIn(decide(standing({ deadline: null }), NOW).events)).toEqual([])
  })

  it('is not said when a row fits and starts', () => {
    const decided = decide(standing({ queue: [LONG, row('short', 20)] }), NOW)

    expect(decided.commands.map((c) => c.kind)).toContain('start-task')
    expect(saidIn(decided.events)).toEqual([])
  })

  /** A full lane would not start a shorter row either. */
  it('is not said when no seat is free', () => {
    const busy = standing({
      concurrency: 1,
      queue: [row('working', 20), LONG],
      started: [taskId('working')],
      running: [{ task: row('working', 20), pane: PANE, since: instant(NOW - mins(5)) }],
    })
    expect(saidIn(decide(busy, NOW).events)).toEqual([])
  })

  /** It starts itself when the running task ends; nobody at the desk is needed. */
  it('is not said while a row that fits waits on a task still running', () => {
    const working = row('working', 20)
    const next = row('next', 10, { preconditions: [{ kind: 'after', tasks: [working.id] }] })
    const waiting = standing({
      queue: [working, next, LONG],
      started: [working.id],
      running: [{ task: working, pane: PANE, since: instant(NOW - mins(5)) }],
    })
    expect(saidIn(decide(waiting, NOW).events)).toEqual([])
  })

  it('leaves the room to say it when the money refused a row too', () => {
    const tight: readonly WindowReading[] = [reading(84)]
    const said = decide(
      standing({ readings: tight, queue: [row('dear', 9), LONG] }),
      NOW,
    ).events.flatMap((e) => (e.kind === 'run.nothing_fits' ? [e] : []))

    expect(said.map((e) => e.by)).toEqual(['the-room'])
  })
})

describe('a queue kept open by a row waiting on the world', () => {
  const sweep = row('noon-drift-sweep', 20, {
    preconditions: [
      { kind: 'file-exists', glob: 'var/liveness/arm-only-evening-push-released' },
    ],
  })

  it('stays dispatching and says a row queued now would start', () => {
    const decided = decide(standing({ queue: [LONG, sweep] }), NOW)
    const [said] = saidIn(decided.events)

    expect(decided.phase).toBe('dispatching')
    expect(said?.closing).toBe(false)
    expect(said?.rows.map((r) => r.task)).toEqual([LONG.id])
  })
})
