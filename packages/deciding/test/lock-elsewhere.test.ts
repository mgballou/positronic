/**
 * Row 34 — the fold of `lock.elsewhere`, and what `runnable` makes of it.
 *
 * Another run's holds sit in `state.locks` beside this run's own, marked with
 * the run. They are replaced whole by each reading, and nothing this run does
 * to its own holds reaches them.
 */
import { describe, expect, it } from 'vitest'

import { runnable } from '../src/commitment.js'
import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import {
  costPerPoint,
  dollars,
  eventId,
  instant,
  lockId,
  mins,
  percent,
  ruleId,
  runId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const T0 = instant(1_787_461_650_000)
const T1 = instant(1_787_461_651_000)

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const EMPTY = EMPTY_RUN_STATE(SEED)

const GPU = lockId('resource:gpu')
const REPO = lockId('engine')
const MIDNIGHT = runId('2026-09-24-midnight')
const OURS = taskId('hotel')
const THEIRS = taskId('bravo')

const origin = { kind: 'core', rule: ruleId('test') } as const

const elsewhere = (
  id: string,
  holds: Extract<Event, { kind: 'lock.elsewhere' }>['holds'],
): Event => ({
  id: eventId(id),
  at: T0,
  kind: 'lock.elsewhere',
  holds,
})

const taken: Event = {
  id: eventId('take'),
  at: T1,
  kind: 'lock.taken',
  lock: REPO,
  task: OURS,
  origin,
  causedBy: null,
}

const released: Event = {
  id: eventId('release'),
  at: T1,
  kind: 'lock.released',
  lock: GPU,
  task: THEIRS,
  origin,
  causedBy: null,
}

const theirs = { lock: GPU, task: THEIRS, run: MIDNIGHT }

describe('another run’s holds', () => {
  it('are folded into the lock table with the run that holds them', () => {
    expect(replay([elsewhere('a', [theirs])], EMPTY).locks).toEqual([
      { lock: GPU, by: THEIRS, run: MIDNIGHT },
    ])
  })

  it('are replaced whole by the next reading, so a release is a shorter list', () => {
    expect(replay([elsewhere('a', [theirs]), elsewhere('b', [])], EMPTY).locks).toEqual([])
  })

  it('leave this run’s own holds alone', () => {
    expect(replay([taken, elsewhere('a', [theirs]), elsewhere('b', [])], EMPTY).locks).toEqual([
      { lock: REPO, by: OURS },
    ])
  })

  it('are not ended by this run releasing a task of the same name', () => {
    expect(replay([elsewhere('a', [theirs]), released], EMPTY).locks).toEqual([
      { lock: GPU, by: THEIRS, run: MIDNIGHT },
    ])
  })

  it('refuse a row on the same lock, and the refusal names the run', () => {
    const row: Task = {
      id: OURS,
      budget: dollars(5),
      minutes: mins(30),
      lock: GPU,
      brief: 'queue/briefs/x.md',
    }
    const state = replay([elsewhere('a', [theirs])], EMPTY)

    expect(
      runnable(
        row,
        state.world,
        state.locks,
        { kind: 'unknown', why: 'no-panes' },
        { now: T1, deadline: SEED.deadline },
      ),
    ).toEqual({ kind: 'blocked', why: 'lock-held', lock: GPU, by: THEIRS, run: MIDNIGHT })
  })
})
