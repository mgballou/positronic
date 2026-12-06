/**
 * The midnight run of 29 August reported *19 of 19 tasks wrote a sentinel* and
 * called itself clean. Its log holds one `queue.loaded` of 19 names, 30 applied
 * `queue.edited` events, 38 `task.started`, and 38 distinct `sentinel.seen` —
 * and the rendered recap page says 38 twice.
 *
 * `RecapFacts.expected` is `RunState.owed`, and `owed` moved on `queue.loaded`
 * and nowhere else. On a refilling lane `queue.loaded` fires once, at 00:05, so
 * every task after the opening queue arrived as an `add` edit and was invisible
 * to the count. The run understated itself by half.
 *
 * His catch, and it took comparing two numbers: *"i see 19/19 sentinels written"*
 * against *"38 tasks finished"*. Nothing else could have flagged it — **19 of 19
 * reads exactly like a clean run**, which is what makes this worth a test rather
 * than a fix.
 */

import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import {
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
import type { Instant, TaskId } from '../src/primitives.js'
import type { Origin, Task } from '../src/queue.js'
import { finishedLine, recapFactsFor } from '../src/recap.js'

const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }

/** A refilling lane, which is the only kind this can happen on. */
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

const START = EMPTY_RUN_STATE(SEED)

const at = (n: number): Instant => instant(1_787_461_650_000 + n * 1_000)

const task = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
})

const caused = (s: string, when: Instant) => ({
  id: eventId(s),
  at: when,
  origin: ORIGIN,
  causedBy: null,
})

const loaded = (ids: readonly string[]): Event => ({
  ...caused('load', at(0)),
  kind: 'queue.loaded',
  tasks: ids.map(task),
})

const added = (id: string, n: number): Event => ({
  ...caused(`add-${id}`, at(n)),
  kind: 'queue.edited',
  edit: { kind: 'add', task: task(id), origin: ORIGIN },
  outcome: { kind: 'applied' },
})

const dropped = (id: string, n: number): Event => ({
  ...caused(`drop-${id}`, at(n)),
  kind: 'queue.edited',
  edit: { kind: 'drop', task: taskId(id), why: 'he said so', origin: ORIGIN },
  outcome: { kind: 'applied' },
})

const started = (id: string, n: number): Event => ({
  ...caused(`start-${id}`, at(n)),
  kind: 'task.started',
  task: taskId(id),
  pane: paneId('wL:p1'),
})

const landed = (id: string, n: number): Event => ({
  id: eventId(`sent-${id}`),
  at: at(n),
  kind: 'sentinel.seen',
  task: taskId(id),
  seenAt: at(n),
  outcome: 'done',
  next: null,
})

const owedAfter = (events: readonly Event[]): readonly TaskId[] => replay(events, START).owed

describe('a task that arrived by refill is a task the run owes', () => {
  it('owes the name an applied add put in the queue', () => {
    expect(owedAfter([loaded(['opening']), added('refilled', 1)])).toEqual([
      taskId('opening'),
      taskId('refilled'),
    ])
  })

  it('owes it once however many times it is re-read', () => {
    // F-11 re-reads the queue every tick, so the same add is offered again and
    // again. `applyEdit` rejects the repeat as `already-queued`; the count must
    // not double even when one slips through as applied.
    expect(
      owedAfter([loaded(['opening']), added('refilled', 1), added('refilled', 2)]),
    ).toEqual([taskId('opening'), taskId('refilled')])
  })

  it('counts the refilled task in what the recap expects', () => {
    const facts = recapFactsFor(replay([loaded(['opening']), added('refilled', 1)], START))
    expect(facts.expected).toHaveLength(2)
  })

  it('names the refilled task as missing when it never wrote a sentinel', () => {
    const facts = recapFactsFor(
      replay([loaded(['opening']), added('refilled', 1), landed('opening', 2)], START),
    )
    expect(facts.complete).toBe(false)
  })
})

describe('an edit that is not an add or a drop leaves what is owed alone', () => {
  const amend = (n: number): Event => ({
    ...caused('amend', at(n)),
    kind: 'queue.edited',
    edit: {
      kind: 'amend',
      task: taskId('opening'),
      patch: { budget: dollars(9) },
      origin: ORIGIN,
    },
    outcome: { kind: 'applied' },
  })

  const reorder = (n: number): Event => ({
    ...caused('reorder', at(n)),
    kind: 'queue.edited',
    edit: { kind: 'reorder', order: [taskId('second'), taskId('opening')], origin: ORIGIN },
    outcome: { kind: 'applied' },
  })

  it('still owes exactly the two it had after an amend', () => {
    expect(owedAfter([loaded(['opening', 'second']), amend(1)])).toEqual([
      taskId('opening'),
      taskId('second'),
    ])
  })

  it('still owes exactly the two it had after a reorder', () => {
    expect(owedAfter([loaded(['opening', 'second']), reorder(1)])).toEqual([
      taskId('opening'),
      taskId('second'),
    ])
  })

  it('owes nothing new from a rejected add', () => {
    const refused: Event = {
      ...caused('refused', at(1)),
      kind: 'queue.edited',
      edit: { kind: 'add', task: task('refilled'), origin: ORIGIN },
      outcome: { kind: 'rejected', why: 'already-queued', detail: 'refilled' },
    }
    expect(owedAfter([loaded(['opening']), refused])).toEqual([taskId('opening')])
  })
})

describe('a deliberate withdrawal stops the run owing a result', () => {
  it('drops the name a pending drop removed', () => {
    expect(owedAfter([loaded(['opening', 'second']), dropped('second', 1)])).toEqual([
      taskId('opening'),
    ])
  })

  it('cannot withdraw a task that is already running', () => {
    // `applyEdit` rejects it, so the reducer never reaches the withdrawal — a
    // drop is not a way to make a run look complete.
    const events = [loaded(['opening']), started('opening', 1), dropped('opening', 2)]
    expect(owedAfter(events)).toEqual([taskId('opening')])
  })
})

describe('the night of 29 August, at its real shape', () => {
  const OPENING = Array.from({ length: 19 }, (_, i) => `opening-${i}`)
  const REFILLED = Array.from({ length: 19 }, (_, i) => `refilled-${i}`)
  const ALL = [...OPENING, ...REFILLED]

  /** One `queue.loaded`, then the rest by edit, every one started and finished. */
  const night = (): readonly Event[] => [
    loaded(OPENING),
    ...REFILLED.map((id, i) => added(id, 100 + i)),
    ...ALL.map((id, i) => started(id, 200 + i)),
    ...ALL.map((id, i) => landed(id, 300 + i)),
  ]

  it('owes all thirty-eight, not the nineteen it opened with', () => {
    expect(owedAfter(night())).toHaveLength(38)
  })

  it('says thirty-eight of thirty-eight, which is what the page said', () => {
    expect(finishedLine(recapFactsFor(replay(night(), START)))).toContain(
      '38 of 38 tasks wrote a sentinel',
    )
  })

  it('is complete, and complete for the right count', () => {
    expect(recapFactsFor(replay(night(), START)).complete).toBe(true)
  })
})
