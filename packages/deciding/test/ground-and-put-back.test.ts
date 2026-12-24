/**
 * **A grounded run holds where it is, in every arm, and ends in none of them.**
 *
 * A stop ends a run by the ordinary door; a grounding must not reach that door
 * at all. Each arm below is one a run could be in when he grounds it, and each
 * is the arm that would otherwise report, end or ask for work:
 *
 * - `Dispatching` refuses every row with `run-grounded` and stays,
 * - `Settling` with everything settled stays, even past the deadline,
 * - `Reporting` before the recap is asked goes back to `Settling`,
 * - `FeedQueue` with nothing to start waits rather than reporting,
 * - `Armed` with nothing to start waits rather than ending,
 *
 * and a stop outranks all of it.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  absPath,
  costPerPoint,
  dollars,
  eventId,
  instant,
  laneId,
  mins,
  paneId,
  percent,
  runId,
  taskId,
  zone,
} from '../src/primitives.js'
import { groundedNotice } from '../src/prompt.js'
import type { Origin, Task } from '../src/queue.js'

const STARTED: Instant = instant(1_787_461_500_000)
const DEADLINE: Instant = instant(1_787_489_940_000)
const NOW: Instant = instant(STARTED + mins(60))

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const RUNNING = taskId('the-one-in-flight')
const WAITING = taskId('the-one-held-on-the-ground')
const PANE = paneId('wG:p1')
const HIS: Origin = { kind: 'human', via: 'cli' }

const task = (id: typeof RUNNING): Task => ({
  id,
  budget: dollars(7),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/x.md',
  cwd: absPath('/repo'),
})

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-23-early-moba-world'),
  lane: laneId('midnight'),
  title: 'early-moba-world',
  startedAt: STARTED,
  ...over,
})

const grounded = (over: Partial<RunState>): RunState =>
  run({ ...over, grounded: { at: NOW, by: HIS } })

const line = (
  kind: 'run.grounded' | 'run.ungrounded' | 'run.stopped',
  at: Instant,
  by: Origin = HIS,
) => ({ at, kind, origin: by, causedBy: null, id: eventId('000000000001') }) as Event

const inFlight = {
  phase: 'dispatching',
  queue: [task(RUNNING), task(WAITING)],
  owed: [RUNNING, WAITING],
  started: [RUNNING],
  running: [{ task: task(RUNNING), pane: PANE, since: STARTED }],
  signals: [{ task: RUNNING, signals: [{ kind: 'pane-painted', at: instant(NOW - mins(5)) }] }],
} as const

/** Everything the run started has finished, and one row is still waiting. */
const settled = {
  phase: 'settling',
  queue: [task(RUNNING), task(WAITING)],
  owed: [RUNNING, WAITING],
  started: [RUNNING],
  sentinels: [{ task: RUNNING, seenAt: NOW, outcome: 'done', next: null }],
} as const

const commandsOf = (state: RunState, now: Instant = NOW) =>
  decide(state, now).commands.map((c) => (c.kind === 'wake' ? `wake:${c.prompt}` : c.kind))

const RECAP = ['wake:build-recap', 'wake:instruction-uncaptured', 'publish']

describe('the fold', () => {
  it('remembers when and by whom', () => {
    expect(reduce(run({}), line('run.grounded', NOW)).grounded).toEqual({ at: NOW, by: HIS })
  })

  it('keeps the first person who said it', () => {
    const twice = reduce(
      reduce(run({}), line('run.grounded', NOW)),
      line('run.grounded', instant(NOW + mins(5)), { kind: 'schedule' }),
    )
    expect(twice.grounded).toEqual({ at: NOW, by: HIS })
  })

  it('puts it back on unground, and moves nothing else', () => {
    const before = grounded(inFlight)
    const after = reduce(before, line('run.ungrounded', instant(NOW + mins(30))))
    expect(after.grounded).toBeNull()
    expect(after.phase).toBe(before.phase)
    expect(after.running).toEqual(before.running)
  })

  it('forgets it when the run ends', () => {
    const ended = reduce(grounded({}), {
      at: NOW,
      kind: 'run.ended',
      outcome: 'finished',
      origin: { kind: 'core', rule: 'the-state-machine' as never },
      causedBy: null,
      id: eventId('000000000002'),
    })
    expect(ended.grounded).toBeNull()
  })
})

describe('grounded while dispatching', () => {
  it('starts nothing, and names the grounding as the reason', () => {
    const decided = decide(grounded(inFlight), NOW)
    expect(decided.commands.map((c) => c.kind)).not.toContain('start-task')
    expect(decided.events.flatMap((e) => (e.kind === 'run.no_room' ? [e.why] : []))).toEqual([
      'run-grounded',
    ])
  })

  /** A stop sends the run to `Settling`; a grounding keeps it here to start again. */
  it('stays dispatching rather than closing the queue', () => {
    expect(decide(grounded(inFlight), NOW).phase).toBe('dispatching')
  })

  it('kills nothing', () => {
    expect(commandsOf(grounded(inFlight))).not.toContain('abandon')
  })

  it('starts the row on the first tick after it is put back', () => {
    const back = reduce(grounded(inFlight), line('run.ungrounded', NOW))
    expect(commandsOf(back)).toContain('start-task')
  })
})

describe('grounded once everything has settled', () => {
  it('would otherwise go back for more work', () => {
    expect(decide(run(settled), NOW).phase).toBe('feed-queue')
  })

  it('stays settling, and asks for nothing', () => {
    expect(decide(grounded(settled), NOW).phase).toBe('settling')
    expect(commandsOf(grounded(settled))).toEqual([])
  })

  it('waits while grounded until the shared cutoff', () => {
    const late = instant(DEADLINE + mins(30))
    expect(decide(run(settled), late).phase).toBe('reporting')
    expect(decide(grounded(settled), instant(late - 1)).phase).toBe('settling')
    expect(decide(grounded(settled), late).phase).toBe('reporting')
  })
})

describe('grounded in reporting, before the recap was asked', () => {
  /** Nothing left to start, so an ordinary run asks for its recap on this tick. */
  const reporting = {
    phase: 'reporting',
    queue: [task(RUNNING)],
    owed: [RUNNING],
    started: [RUNNING],
    sentinels: [{ task: RUNNING, seenAt: NOW, outcome: 'done', next: null }],
  } as const

  it('would otherwise ask for the recap', () => {
    for (const kind of RECAP) expect(commandsOf(run(reporting))).toContain(kind)
  })

  it('goes back to settling and asks for none of it', () => {
    expect(decide(grounded(reporting), NOW).phase).toBe('settling')
    for (const kind of RECAP) expect(commandsOf(grounded(reporting))).not.toContain(kind)
  })
})

describe('grounded with an empty queue', () => {
  const empty = { phase: 'feed-queue', queue: [], owed: [] } as const

  it('asks for no work', () => {
    expect(commandsOf(grounded(empty))).toEqual([])
  })

  it('waits in feed-queue rather than reporting', () => {
    const late = instant(DEADLINE - mins(10))
    expect(decide(run(empty), late).phase).toBe('reporting')
    expect(decide(grounded(empty), late).phase).toBe('feed-queue')
  })

  /** `Armed → Idle` is `run.ended`, which is the one thing a grounding must not do. */
  it('waits in armed rather than ending', () => {
    const armed = { phase: 'armed', queue: [], owed: [], refill: false } as const
    expect(decide(run(armed), NOW).phase).toBe('idle')
    expect(decide(grounded(armed), NOW).phase).toBe('armed')
  })
})

describe('grounded and then stopped', () => {
  const both = (over: Partial<RunState>) => ({
    ...grounded(over),
    stopped: { at: NOW, by: HIS },
  })

  it('refuses for the stop, which outranks the grounding', () => {
    const why = decide(both(inFlight), NOW).events.flatMap((e) =>
      e.kind === 'run.no_room' ? [e.why] : [],
    )
    expect(why).toEqual(['run-stopped'])
  })

  it('reports, because the stop is an ending and the grounding is not', () => {
    expect(decide(both(settled), NOW).phase).toBe('reporting')
  })
})

describe('the sentence every prompt carries', () => {
  it('is absent on a run that is not grounded', () => {
    expect(groundedNotice(run({}))).toBeNull()
  })

  it('says the run is grounded, by whom, and how it goes back', () => {
    const said = groundedNotice(grounded({})) ?? ''
    expect(said).toContain('**This run is grounded.**')
    expect(said).toContain('from the command line')
    expect(said).toContain('2026-09-23-early-moba-world')
    expect(said).toContain('`unground`')
    expect(said).toContain('do not write its recap')
  })

  it('is absent once the run is stopped, because that is an ending', () => {
    expect(groundedNotice({ ...grounded({}), stopped: { at: NOW, by: HIS } })).toBeNull()
  })
})
