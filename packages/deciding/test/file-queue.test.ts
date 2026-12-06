/**
 * `RunState.fileQueue` — the queue as the lane's files last said it, which the
 * daemon diffs the files against.
 *
 * The adversarial review of 24 September, row 12: the diff was taken against
 * `queue`, so an edit through `var/control` read as the file disagreeing and
 * was undone on the next tick. These pin the fold that keeps the two apart —
 * the file's own edits move it, applied or refused, and nobody else's do.
 */

import { describe, expect, it } from 'vitest'

import type { Event, QueueEditResult, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, fileQueueOf, replay } from '../src/event.js'
import {
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Origin, QueueEdit, Task } from '../src/queue.js'
import { QUEUE_FILE_SOURCE } from '../src/queue.js'

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: null,
  concurrency: 1,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const FILE: Origin = { kind: 'source', source: QUEUE_FILE_SOURCE }
const DESK: Origin = { kind: 'human', via: 'cli' }

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  ...over,
})

let n = 0
const event = (body: Record<string, unknown>): Event =>
  ({
    id: eventId(`e-${(n += 1)}`),
    at: instant(1_787_461_650_000 + n * 1_000),
    causedBy: null,
    ...body,
  }) as Event

const loaded = (tasks: readonly Task[]): Event =>
  event({ kind: 'queue.loaded', tasks, origin: { kind: 'schedule' } })

const edited = (edit: QueueEdit, outcome: QueueEditResult = { kind: 'applied' }): Event =>
  event({ kind: 'queue.edited', edit, outcome, origin: edit.origin })

const idsOf = (tasks: readonly Task[]): readonly string[] => tasks.map((t) => String(t.id))

describe('what the file last said', () => {
  it('is what the claim loaded', () => {
    const state = replay([loaded([task('alpha')])], EMPTY_RUN_STATE(SEED))
    expect(idsOf(fileQueueOf(state))).toEqual(['alpha'])
  })

  it('does not move on an edit from the control directory, though the queue does', () => {
    const state = replay(
      [
        loaded([task('alpha'), task('bravo')]),
        edited({ kind: 'add', task: task('charlie'), origin: DESK }),
        edited({ kind: 'drop', task: taskId('bravo'), why: 'not tonight', origin: DESK }),
      ],
      EMPTY_RUN_STATE(SEED),
    )
    expect(idsOf(state.queue)).toEqual(['alpha', 'charlie'])
    expect(idsOf(fileQueueOf(state))).toEqual(['alpha', 'bravo'])
  })

  it('moves on the file’s own edits, a refused one included', () => {
    const state = replay(
      [
        loaded([task('alpha')]),
        edited({ kind: 'drop', task: taskId('alpha'), why: 'gone', origin: DESK }),
        edited(
          { kind: 'add', task: task('alpha'), origin: FILE },
          { kind: 'rejected', why: 'already-queued', detail: 'alpha' },
        ),
        edited({ kind: 'add', task: task('bravo'), origin: FILE }),
        edited({
          kind: 'amend',
          task: taskId('bravo'),
          patch: { pools: ['claude'] },
          origin: FILE,
        }),
      ],
      EMPTY_RUN_STATE(SEED),
    )
    expect(fileQueueOf(state)).toEqual([task('alpha'), task('bravo', { pools: ['claude'] })])
    expect(state.queue).toEqual([task('bravo', { pools: ['claude'] })])
  })

  it('reads as the queue on a state built by hand', () => {
    const state = { ...EMPTY_RUN_STATE(SEED), queue: [task('alpha')] }
    expect(fileQueueOf(state)).toEqual([task('alpha')])
  })
})

describe('an amend that takes a field off', () => {
  it('leaves the row without it, rather than holding a null', () => {
    const state = replay(
      [
        loaded([task('alpha', { pools: ['codex'], class: 'code' })]),
        edited({ kind: 'amend', task: taskId('alpha'), patch: { pools: null }, origin: FILE }),
      ],
      EMPTY_RUN_STATE(SEED),
    )
    expect(state.queue).toEqual([task('alpha', { class: 'code' })])
    expect(state.queue.some((t) => 'pools' in t)).toBe(false)
  })
})
