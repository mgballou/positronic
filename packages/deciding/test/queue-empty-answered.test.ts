/**
 * **The fold marks an answered `queue-empty` ask, and drops that ask once a
 * row that was still running at answer time finishes.**
 *
 * Run `2026-09-29-noon`: the answer at 1:09 PM, *"No refill"*, was a
 * `recovery.accepted` with no escalation open, and it folded to nothing. The
 * run waited in `feed-queue` for work the desk had declined to send until he
 * stopped it at 3:16. The answer alone does not end a run; this fold test
 * covers the separate need to ask again once the last row is out.
 */

import { describe, expect, it } from 'vitest'

import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import {
  agentName,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'
import type { Origin, Task } from '../src/queue.js'

const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const at = (n: number): Instant => instant(1_787_461_650_000 + n * 1_000)

const task = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
})

const caused = (s: string, n: number) => ({
  id: eventId(s),
  at: at(n),
  origin: ORIGIN,
  causedBy: null,
})

const loaded = (n: number, ids: readonly string[]): Event => ({
  ...caused(`load-${n}`, n),
  kind: 'queue.loaded',
  tasks: ids.map(task),
})

const started = (id: string, n: number): Event => ({
  ...caused(`start-${id}`, n),
  kind: 'task.started',
  task: taskId(id),
  pane: paneId('wL:p1'),
})

const landed = (id: string, n: number): Event => ({
  id: eventId(`sentinel-${id}`),
  at: at(n),
  kind: 'sentinel.seen',
  task: taskId(id),
  seenAt: at(n),
  outcome: 'done',
  next: null,
})

const askedQueueEmpty = (n: number): Event =>
  ({
    ...caused(`ask-${n}`, n),
    kind: 'prompt.sent',
    prompt: 'queue-empty',
    to: agentName('assistant'),
  }) as never

const answer = (n: number, answers: string | null | undefined): Event => ({
  ...caused(`answer-${n}`, n),
  kind: 'recovery.accepted',
  commands: [],
  what: 'No refill',
  ...(answers === undefined ? {} : { answers }),
})

const after = (events: readonly Event[]): RunState => replay(events, EMPTY_RUN_STATE(SEED))

describe('an answer that names queue-empty', () => {
  it('marks its ask as answered, though no escalation is open', () => {
    const state = after([loaded(0, ['plan']), askedQueueEmpty(1), answer(2, 'queue-empty')])
    expect(state.escalation).toBeNull()
    expect(state.asked['queue-empty']?.answeredAt).toBe(at(2))
  })

  it('is void once a queue arrives, with its ask', () => {
    const state = after([
      loaded(0, ['plan']),
      askedQueueEmpty(1),
      answer(2, 'queue-empty'),
      loaded(3, ['plan', 'more']),
    ])
    expect(state.asked['queue-empty']).toBeUndefined()
  })
})

describe('an answer that names something else, or nothing', () => {
  it.each([['000000000042'], [null], [undefined]])('named %s, is not kept', (answers) => {
    const state = after([loaded(0, ['plan']), askedQueueEmpty(1), answer(2, answers)])
    expect(state.asked['queue-empty']?.answeredAt).toBeUndefined()
  })
})

describe('the last running row resolving', () => {
  it('voids an answer given while it ran, so the question is put again', () => {
    const state = after([
      loaded(0, ['plan']),
      started('plan', 1),
      askedQueueEmpty(2),
      answer(3, 'queue-empty'),
      landed('plan', 4),
    ])
    expect(state.running).toHaveLength(0)
    expect(state.asked['queue-empty']).toBeUndefined()
  })

  it('leaves an ask still waiting on its answer alone', () => {
    const state = after([
      loaded(0, ['plan']),
      started('plan', 1),
      askedQueueEmpty(2),
      landed('plan', 4),
    ])
    expect(state.asked['queue-empty']?.landed).toBe(1)
  })

  it('keeps an answer that came after it', () => {
    const state = after([
      loaded(0, ['plan']),
      started('plan', 1),
      askedQueueEmpty(2),
      landed('plan', 4),
      answer(5, 'queue-empty'),
    ])
    expect(state.asked['queue-empty']?.answeredAt).toBe(at(5))
  })

  it('does not void the answer while another row still runs', () => {
    const state = after([
      loaded(0, ['plan', 'sweep']),
      started('plan', 1),
      started('sweep', 1),
      askedQueueEmpty(2),
      answer(3, 'queue-empty'),
      landed('sweep', 4),
    ])
    expect(state.running).toHaveLength(1)
    expect(state.asked['queue-empty']?.answeredAt).toBe(at(3))
  })
})
