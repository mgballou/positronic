/**
 * M6-01 — a lane whose `until` is `null` has no cutoff.
 *
 * Before this the schema required `HH:MM`, so the noon lane said `23:59` and
 * meant *no cutoff* (decision 64). The lie was cheap at noon and expensive
 * everywhere the deadline decides something: a task estimated past midnight was
 * refused, `Settling` read the day as over, and a refilling lane stopped asking
 * an hour before it. `null` reads as a deadline never reached, at every one of
 * those places.
 */
import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const NOW: Instant = instant(1_787_461_650_000)
/** Half an hour out, so every task below is estimated past it. */
const TIGHT: Instant = instant(1_787_463_450_000)

const PANE = paneId('wG:p1')
const LONG = taskId('long-task')

const seed = (deadline: Instant | null, refill = true): RunSeed => ({
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline,
  concurrency: 3,
  idleSpan: mins(20),
  refill,
  recapWait: mins(10),
})

const long: Task = {
  id: LONG,
  budget: dollars(6),
  minutes: mins(240),
  lock: null,
  brief: 'queue/briefs/x.md',
}

const ROOM: readonly WindowReading[] = [
  {
    kind: 'reading',
    percent: percent(42),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: PANE,
    paneState: 'working',
  },
]

const run = (deadline: Instant | null, over: Partial<RunState>, refill = true): RunState => ({
  ...EMPTY_RUN_STATE(seed(deadline, refill)),
  ...over,
})

const starts = (state: RunState): readonly string[] =>
  decide(state, NOW)
    .commands.filter((c) => c.kind === 'start-task')
    .map((c) => String(c.task))

describe('a deadline half an hour out', () => {
  const dispatching = run(TIGHT, { phase: 'dispatching', queue: [long], readings: ROOM })

  it('refuses a task that cannot finish before it', () => {
    expect(starts(dispatching)).toEqual([])
  })

  it('settles, because the deadline has closed the queue', () => {
    expect(decide(dispatching, NOW).phase).toBe('settling')
  })

  it('is past for a run that is holding', () => {
    const held = run(TIGHT, { phase: 'holding', queue: [long], readings: ROOM })
    expect(decide(held, instant(TIGHT + mins(5))).phase).toBe('settling')
  })

  it('stops a refilling run asking, inside the margin', () => {
    // F-49 — under REFILL_MARGIN of the cutoff there is nothing worth asking for.
    const feeding = run(TIGHT, { phase: 'feed-queue', queue: [], readings: ROOM })
    expect(decide(feeding, NOW).phase).toBe('reporting')
  })
})

describe('no cutoff at all', () => {
  const dispatching = run(null, { phase: 'dispatching', queue: [long], readings: ROOM })

  it('starts the same task', () => {
    expect(starts(dispatching)).toEqual([LONG])
  })

  it('keeps dispatching', () => {
    expect(decide(dispatching, NOW).phase).toBe('dispatching')
  })

  it('is never past, however late the run reads the clock', () => {
    const held = run(null, { phase: 'holding', queue: [long], readings: ROOM })
    expect(decide(held, instant(NOW + mins(60 * 24 * 365))).phase).toBe('dispatching')
  })

  /**
   * `LaneConfig` refuses `refill: true` with no cutoff, so no loaded config
   * reaches these two. They stay because `decide` reads a `RunSeed`, not a
   * config, and the reason the schema refuses the pair is exactly what they
   * show: with no deadline to stop it, the asking has no end.
   */
  it('leaves a refilling run time to ask', () => {
    const feeding = run(null, { phase: 'feed-queue', queue: [], readings: ROOM })
    expect(decide(feeding, NOW).commands).toEqual([{ kind: 'wake', prompt: 'queue-empty' }])
  })

  it('keeps a refilling run in feed-queue rather than reporting', () => {
    const feeding = run(null, { phase: 'feed-queue', queue: [], readings: ROOM })
    expect(decide(feeding, NOW).phase).toBe('feed-queue')
  })
})

/**
 * The lane the config now allows and the one this was proposed for: noon, with
 * no cutoff and nothing to refill with. Its queue ends on its own, so there is
 * nothing for a deadline to bound.
 */
describe('no cutoff and no refill', () => {
  const emptied = run(null, { phase: 'dispatching', queue: [], readings: ROOM }, false)

  it('asks for nothing when the queue empties', () => {
    expect(decide(emptied, NOW).commands).toEqual([])
  })

  it('settles on the empty queue rather than waiting on a cutoff', () => {
    expect(decide(emptied, NOW).phase).toBe('settling')
  })

  it('settles at the same tick however late the clock reads', () => {
    expect(decide(emptied, instant(NOW + mins(60 * 24 * 365))).phase).toBe('settling')
  })

  /**
   * `Settling` routes through `FeedQueue` whenever there is time and room, and
   * with no cutoff there is always time — so the ending a non-refilling lane
   * reaches is one tick longer than a lane with a deadline. It still ends:
   * `FeedQueue` asks `mayRefill`, which is false, and reports. Both ticks are
   * here because the phase a run reports from is in the log, and this is the
   * shape `until: null` puts there.
   */
  it('passes through feed-queue on the way out', () => {
    const settling = run(null, { phase: 'settling', queue: [], readings: ROOM }, false)
    expect(decide(settling, NOW).phase).toBe('feed-queue')
  })

  it('asks for nothing there, and reports on the next tick', () => {
    const feeding = run(null, { phase: 'feed-queue', queue: [], readings: ROOM }, false)
    expect(decide(feeding, NOW).commands).toEqual([])
    expect(decide(feeding, NOW).phase).toBe('reporting')
  })

  it('still starts a task no deadline can refuse', () => {
    const dispatching = run(
      null,
      { phase: 'dispatching', queue: [long], readings: ROOM },
      false,
    )
    expect(starts(dispatching)).toEqual([LONG])
  })
})
