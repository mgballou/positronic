/**
 * The 2026-08-26 midnight run never produced a recap, and it was a liveness
 * bug rather than a cost one.
 *
 * Measured off its own log: 16 `task.started` against 11 `sentinel.seen` and 11
 * `agent.retired`, with five ids started twice. A sentinel is one file per task
 * id and the daemon had already read it, so the second pane for each of those
 * ids could never resolve. `settling` returns straight back to `Settling` while
 * `running` is non-empty, so the run entered `Settling` at 11:35:01 and was
 * still there an hour later — zero `task.abandoned` in 21,997 events, because a
 * ghost pane keeps painting and never fails the no-signal-past-backstop test.
 * `Reporting` is the only phase that sends `build-recap`.
 *
 * Two halves, and this file holds the second: a task with a sentinel is never
 * started (`#startTask`, covered in the daemon), and a run that already holds
 * one gets out of `Settling` anyway.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Phase, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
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

const NOW: Instant = instant(1_787_735_644_640)
const DEADLINE: Instant = instant(1_787_745_600_000)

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

/** One of the five, by its real name. */
const SMACKY = taskId('find-smacky')

const smacky: Task = {
  id: SMACKY,
  budget: dollars(4),
  minutes: mins(35),
  lock: null,
  brief: 'queue/briefs/find-smacky.md',
}

const SEEN_AT: Instant = instant(1_787_732_311_217)
const SECOND_START: Instant = instant(1_787_735_644_640)

/**
 * The shape the log recorded: the sentinel is in, the first agent was retired,
 * and a second pane is running against the same id. The second pane paints
 * constantly, so its last signal is always fresh and its backstop is hours out
 * — nothing about it looks stalled.
 */
const ghost = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'settling',
  queue: [smacky],
  started: [SMACKY],
  running: [{ task: smacky, pane: paneId('w55:p1'), since: SECOND_START }],
  sentinels: [{ task: SMACKY, seenAt: SEEN_AT, outcome: 'Found — it is Smacky.', next: null }],
  signals: [{ task: SMACKY, signals: [{ kind: 'pane-painted', at: NOW }] }],
  deadline: DEADLINE,
  ...over,
})

const phaseOf = (state: RunState, now: Instant = NOW): Phase => decide(state, now).phase

describe('a task started twice, after its sentinel was already in', () => {
  it('closes the pane that can never write one', () => {
    expect(decide(ghost(), NOW).commands).toEqual([
      { kind: 'abandon', task: SMACKY, why: 'already-finished' },
    ])
  })

  /**
   * The old code's answer, and the whole bug: `completionOf` says `finished`,
   * `abandonments` finds nothing to close, and the phase never moves.
   */
  it('leaves settling once it is closed', () => {
    const closed = ghost({
      running: [],
      abandoned: [{ task: SMACKY, why: 'already-finished', at: NOW }],
    })
    expect(phaseOf(closed)).not.toBe('settling')
  })

  /**
   * The end-to-end claim, ticked rather than asserted: run `decide`, apply the
   * abandon it asks for, and repeat. On the old code this never leaves
   * `settling` and the loop runs out. Deliberately not `reduce` — the point is
   * that the phase is reachable from the commands `decide` itself emits.
   */
  it('reaches reporting within a few ticks, so build-recap can be sent', () => {
    let state = ghost()
    let phase: Phase = state.phase

    for (let tick = 0; tick < 5 && phase !== 'reporting'; tick += 1) {
      const decided = decide(state, NOW)
      phase = decided.phase
      for (const command of decided.commands) {
        if (command.kind !== 'abandon') continue
        state = {
          ...state,
          phase: decided.phase,
          running: state.running.filter((r) => r.task.id !== command.task),
          abandoned: [...state.abandoned, { task: command.task, why: command.why, at: NOW }],
        }
      }
      state = { ...state, phase: decided.phase }
    }

    expect(phase).toBe('reporting')
  })

  /** A run past its deadline gets out the same way. It was, that night, by hours. */
  it('gets out past the deadline too', () => {
    const late = instant(DEADLINE + mins(240))
    expect(decide(ghost(), late).commands).toContainEqual({
      kind: 'abandon',
      task: SMACKY,
      why: 'already-finished',
    })
  })
})

describe('a task running with no sentinel', () => {
  it('is left alone, because it may still write one', () => {
    const working = ghost({ sentinels: [] })
    expect(decide(working, NOW).commands).toEqual([])
    expect(phaseOf(working)).toBe('settling')
  })
})
