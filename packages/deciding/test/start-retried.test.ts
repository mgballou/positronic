/**
 * A retry that re-issues the start, and the night that proved it had to.
 *
 * 2026-09-12-midnight started three agents on one dispatch tick. Two missed the
 * sixty-second readiness window — `example-bound-the-admitted-work` at event
 * 38, `spc-intimidate-the-games-way` at 39 — and the third,
 * `core-a-second-answer-is-heard`, came up and worked at event 45. So the
 * launch path was healthy and the two failures were contention: the machine was
 * carrying 6.5 GB of swap and 33 `claude` processes, and a throwaway agent
 * started by hand in the same repo fourteen minutes later was ready in three
 * seconds.
 *
 * The run then wrote six `fault.retried` lines over 113 seconds, every one of
 * them saying it had *waited out backoff N*, and escalated. **Nothing started
 * anything between the raise and the escalation**, so a person was asked about
 * a condition nobody had re-tested, on behalf of a task the fault did not name.
 *
 * These pin the two halves of the repair: the fault names the row, and the
 * retry starts it again.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Command, EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Fault } from '../src/fault.js'
import { RECOVERY } from '../src/fault.js'
import type { Instant } from '../src/primitives.js'
import {
  costPerPoint,
  clockFace,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  secs,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'

const NOW: Instant = instant(1_789_185_904_677)
const DEADLINE: Instant = instant(NOW + mins(600))

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const REFUSED = taskId('example-bound-the-admitted-work')

const refusedRow: Task = {
  id: REFUSED,
  budget: dollars(9),
  minutes: mins(120),
  lock: null,
  brief: 'queue/briefs/example-bound-the-admitted-work.md',
}

const reading: WindowReading = {
  kind: 'reading',
  percent: percent(3),
  resetFace: clockFace('4:20am'),
  readAt: NOW,
  source: paneId('wC:p1'),
  paneState: 'working',
}

/** Event 38, as the log wrote it, with the field it was missing. */
const refusal: Fault = {
  kind: 'agent-start-refused',
  agent: 'example-bound-the-admitted-work',
  task: REFUSED,
  attempts: 0,
  detail: `${REFUSED} did not become ready for input within 60000ms of starting.`,
}

const degraded = (over: Partial<RunState> = {}, attempts = 0): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'degraded',
  queue: [refusedRow],
  readings: [reading],
  fault: {
    fault: refusal,
    since: NOW,
    attempts: Array.from({ length: attempts }, (_, i) => ({
      at: instant(NOW + secs(i)),
      what: 'started it again',
      result: 'refused',
    })),
  },
  ...over,
})

/** Past the five-second backoff, so the tick that lands here is an attempt. */
const LATER: Instant = instant(NOW + mins(1))

const starts = (commands: readonly Command[]): readonly string[] =>
  commands.flatMap((c) => (c.kind === 'start-task' ? [c.task] : []))

const retryOn = (events: readonly EventDraft[]): EventDraft | undefined =>
  events.find((e) => e.kind === 'fault.retried')

describe('the retry that re-issues the start', () => {
  it('starts the refused row again rather than waiting beside it', () => {
    expect(starts(decide(degraded(), LATER).commands)).toEqual([REFUSED])
  })

  /**
   * The log line is the whole record of what a night did, and six of them said
   * *waited out backoff N* about a tick that had waited and nothing else.
   */
  it('says it started it, and names what it started', () => {
    const made = retryOn(decide(degraded(), LATER).events)

    expect(made?.kind === 'fault.retried' ? made.attempt.what : '').toContain(REFUSED)
    expect(made?.kind === 'fault.retried' ? made.attempt.what : '').not.toContain('waited out')
  })

  /**
   * The attempt is composed before the command runs, so its result is written
   * forward. `decide` is pure and a line claiming what the start did would be a
   * guess.
   */
  it('does not claim an outcome the command has not reached yet', () => {
    const made = retryOn(decide(degraded(), LATER).events)

    expect(made?.kind === 'fault.retried' ? made.attempt.result : '').toContain('start is out')
  })

  it('numbers the attempt it just made', () => {
    const made = retryOn(decide(degraded({}, 2), LATER).events)

    expect(made?.kind === 'fault.retried' ? made.attempt.what : '').toContain('3')
  })

  /** A backoff that has not ended is still a backoff. Nothing goes out. */
  it('issues no start while it is still holding', () => {
    const soon = instant(NOW + secs(1))
    const decided = decide(degraded(), soon)

    expect(starts(decided.commands)).toEqual([])
    expect(decided.commands.map((c) => c.kind)).toContain('hold-until')
  })

  /**
   * **The escalation now comes after real attempts.** Three of them, because a
   * start costs `startupTimeout` where a wait cost five seconds, and six of
   * those would hold `Degraded` for eighteen minutes over one row.
   */
  it('escalates once the attempts are spent, and not before', () => {
    const budget = RECOVERY['agent-start-refused']
    if (budget.kind !== 'retry-then-escalate') throw new Error('unreachable')

    expect(decide(degraded({}, budget.upTo - 1), LATER).phase).toBe('degraded')
    expect(decide(degraded({}, budget.upTo), LATER).phase).toBe('escalating')
  })
})

describe('the re-attempt that landed', () => {
  /**
   * Nothing else can clear this fault. `retest` in the shell clears what it can
   * go and look at, and `ClaudeCodeHarness.start` closes the workspace it made
   * on the way out of a failed start — so there is no pane to stat and no name
   * to resolve. The run's own record of the row starting is the evidence.
   */
  it('clears the fault once the row it refused has started', () => {
    const started = degraded({ started: [REFUSED] })
    const decided = decide(started, LATER)

    expect(decided.events.map((e) => e.kind)).toContain('fault.cleared')
    expect(decided.phase).toBe('dispatching')
  })

  /**
   * Ahead of the backoff test on purpose: the start is issued at the top of a
   * tick and answers up to `startupTimeout` later, so the tick that can see it
   * worked is inside the next backoff.
   */
  it('clears it without waiting for the next backoff to come due', () => {
    const soon = instant(NOW + secs(1))

    expect(decide(degraded({ started: [REFUSED] }), soon).phase).toBe('dispatching')
  })

  /** A row that resolved, was abandoned or left the queue is equally not refused. */
  it('clears the fault when the row has left the queue altogether', () => {
    expect(decide(degraded({ queue: [] }), LATER).phase).toBe('dispatching')
  })

  /**
   * **A limit that is reached stops starting, and a retry is a start.**
   *
   * `Degraded` asks none of the questions `startWhatFits` asks, so without the
   * guard this is the one start in the tree that could reach a pane past the
   * cap. It clears instead, and `Dispatching` is the layer that names the
   * reason in `run.no_room`.
   */
  it('clears rather than re-issuing a start the run would refuse', () => {
    const other: Task = { ...refusedRow, id: taskId('core-a-second-answer-is-heard') }
    const full = degraded({
      queue: [refusedRow, other],
      running: [{ task: other, pane: paneId('wD:p1'), since: NOW }],
      concurrency: 1,
    })
    const decided = decide(full, LATER)

    expect(starts(decided.commands)).toEqual([])
    expect(decided.events.map((e) => e.kind)).toContain('fault.cleared')
  })

  /** The run is over, so nothing may start, a re-attempt least of all. */
  it('clears rather than re-issuing a start into a stopped run', () => {
    const stopped = degraded({ stopped: { at: NOW, by: { kind: 'schedule' } } })

    expect(starts(decide(stopped, LATER).commands)).toEqual([])
  })

  it('keeps the fault standing while the row is still waiting to start', () => {
    expect(decide(degraded(), LATER).phase).toBe('degraded')
  })
})

describe('a refused start that is nobody’s row', () => {
  /** The helper desk opens through the same seam and has no queue row behind it. */
  const desk = degraded({
    fault: { fault: { ...refusal, task: null }, since: NOW, attempts: [] },
  })

  it('retries by waiting, the way every refused start used to', () => {
    const decided = decide(desk, LATER)

    expect(starts(decided.commands)).toEqual([])
    const made = retryOn(decided.events)
    expect(made?.kind === 'fault.retried' ? made.attempt.what : '').toContain('waited out')
  })

  it('is not cleared by a row it never named', () => {
    expect(decide({ ...desk, started: [REFUSED] }, LATER).phase).toBe('degraded')
  })
})
