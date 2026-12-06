/**
 * **A run takes a stop that stops.**
 *
 * `stop` was once a verb the fold only recorded, so it wrote the arrival down
 * and the run did not move. On 6 September he
 * changed his mind mid-run — M7 had landed at 5:02 PM and the queue was empty
 * by his own instruction — and the daemon went to `FeedQueue` and asked for
 * work he had already said not to start. The lever that worked was `launchctl
 * bootout`, which leaves *"cut off by SIGTERM before the run ended"*: no
 * `run.ended`, no recap, no record of why.
 *
 * Four clauses, one per arm of `decide`, and a fifth that is an absence:
 *
 * - nothing refills,
 * - nothing new starts, and the refusal names the stop rather than the money,
 * - the queue counts as closed, so the run reaches `Settling` rather than
 *   deciding *stay here* until the maximum-life backstop catches it,
 * - `Settling` reports rather than going back for work,
 * - and **nothing is killed**. A task in flight is not read at all.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { RunSeed, RunState } from '../src/event.js'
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
import type { Origin, Task } from '../src/queue.js'

/** 00:05, the midnight lane's real start, and 08:00, its real cutoff. */
const STARTED: Instant = instant(1_787_461_500_000)
const DEADLINE: Instant = instant(1_787_489_940_000)

/** 01:05 — an hour in, with hours of deadline left, so nothing here is the clock. */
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
const WAITING = taskId('the-one-that-must-not-start')
const PANE = paneId('wG:p1')

const task = (id: typeof RUNNING): Task => ({
  id,
  budget: dollars(7),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/x.md',
  cwd: absPath('/repo'),
})

const HIS: Origin = { kind: 'human', via: 'cli' }

/** The stop, as `foldControl` writes it and `reduce` reads it. */
const stoppedAt = (at: Instant, by: Origin = HIS) =>
  ({
    at,
    kind: 'run.stopped',
    origin: by,
    causedBy: null,
    id: eventId('000000000001'),
  }) as const

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-06-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  startedAt: STARTED,
  ...over,
})

const stopped = (over: Partial<RunState>): RunState =>
  run({ ...over, stopped: { at: NOW, by: HIS } })

/**
 * One task running, one still queued: the shape the whole thing turns on.
 *
 * The signal is not decoration. §5.2's backstop closes a task that has gone
 * quiet past `idleSpan`, so a running task with no signals is abandoned by the
 * ordinary machinery on the first tick — and every assertion below about
 * killing nothing would pass against a task that was already dead.
 */
const inFlight = {
  phase: 'dispatching',
  queue: [task(RUNNING), task(WAITING)],
  owed: [RUNNING, WAITING],
  started: [RUNNING],
  running: [{ task: task(RUNNING), pane: PANE, since: STARTED }],
  signals: [{ task: RUNNING, signals: [{ kind: 'pane-painted', at: instant(NOW - mins(5)) }] }],
} as const

const refusals = (state: RunState) =>
  decide(state, NOW).events.flatMap((e) => (e.kind === 'run.no_room' ? [e.why] : []))

const commandsOf = (state: RunState) => decide(state, NOW).commands.map((c) => c.kind)

describe('the fold', () => {
  it('remembers when the run was stopped and who stopped it', () => {
    const after = reduce(run({}), stoppedAt(NOW))
    expect(after.stopped).toEqual({ at: NOW, by: HIS })
  })

  /** A second file is a second person asking for something already happening. */
  it('keeps the first person who said it', () => {
    const later = instant(NOW + mins(30))
    const twice = reduce(
      reduce(run({}), stoppedAt(NOW)),
      stoppedAt(later, { kind: 'schedule' }),
    )
    expect(twice.stopped).toEqual({ at: NOW, by: HIS })
  })

  /** `overran` is cleared here for the same reason: it belongs to the run that ended. */
  it('forgets it when the run ends, so the next one in the log is not born stopped', () => {
    const ended = reduce(reduce(run({}), stoppedAt(NOW)), {
      at: instant(NOW + mins(60)),
      kind: 'run.ended',
      outcome: 'stopped',
      origin: { kind: 'core', rule: 'the-state-machine' as never },
      causedBy: null,
      id: eventId('000000000002'),
    })
    expect(ended.stopped).toBeNull()
  })
})

describe('a run nobody stopped', () => {
  const going = run(inFlight)

  it('starts the task that is still waiting', () => {
    expect(commandsOf(going)).toContain('start-task')
  })

  it('stays dispatching', () => {
    expect(decide(going, NOW).phase).toBe('dispatching')
  })
})

describe('a run he stopped, with a task in flight', () => {
  const halted = stopped(inFlight)

  it('starts nothing', () => {
    expect(commandsOf(halted)).not.toContain('start-task')
  })

  it('names the stop as the refusal, not the money and not the clock', () => {
    expect(refusals(halted)).toEqual(['run-stopped'])
  })

  /**
   * The clause that keeps the backstop out of this. Refusing every row and
   * staying in `Dispatching` is a phase that never converges, which is the
   * defect a maximum life exists to catch — and being caught by the backstop is
   * not what a graceful ending looks like.
   */
  it('goes to settling rather than deciding to stay where it is', () => {
    expect(decide(halted, NOW).phase).toBe('settling')
  })

  it('kills nothing on the way', () => {
    expect(commandsOf(halted)).not.toContain('abandon')
  })
})

describe('a run he stopped, still settling', () => {
  const waiting = stopped({ ...inFlight, phase: 'settling' })

  /** §6.5 — the deadline governs what may start, never what must finish. */
  it('waits for the task that is still going', () => {
    expect(decide(waiting, NOW).phase).toBe('settling')
  })

  it('does not touch it', () => {
    expect(decide(waiting, NOW).commands).toEqual([])
  })
})

describe('a run he stopped, once the last task has settled', () => {
  const settled = {
    phase: 'settling',
    queue: [task(RUNNING), task(WAITING)],
    owed: [RUNNING, WAITING],
    started: [RUNNING],
    sentinels: [{ task: RUNNING, seenAt: NOW, outcome: 'done', next: null }],
  } as const

  /**
   * With hours of deadline left and a refilling lane, an ordinary run leaves
   * `Settling` for `FeedQueue` and asks for more. That is the 6 September
   * afternoon exactly, and it is the edge this closes.
   */
  it('would otherwise go back for more work', () => {
    expect(decide(run(settled), NOW).phase).toBe('feed-queue')
  })

  it('reports instead', () => {
    expect(decide(stopped(settled), NOW).phase).toBe('reporting')
  })
})

describe('a stopped run that has run out of queue', () => {
  const empty = { phase: 'feed-queue', queue: [], owed: [] } as const

  it('asks for work when nobody stopped it', () => {
    expect(decide(run(empty), NOW).commands).toEqual([{ kind: 'wake', prompt: 'queue-empty' }])
  })

  it('asks for nothing', () => {
    expect(decide(stopped(empty), NOW).commands).toEqual([])
  })

  it('reports rather than waiting in feed-queue for work it refused', () => {
    expect(decide(stopped(empty), NOW).phase).toBe('reporting')
  })

  /**
   * `Armed → Idle` is `run.ended` and nothing else — no publish and no
   * `build-recap`. That is the right ending for a lane whose queue drained and
   * the wrong one for a stop, because the recap is the record SIGTERM did not
   * leave.
   */
  it('reports from armed too, rather than ending with nothing written', () => {
    const armed = { phase: 'armed', queue: [], owed: [], refill: false } as const
    expect(decide(run(armed), NOW).phase).toBe('idle')
    expect(decide(stopped(armed), NOW).phase).toBe('reporting')
  })
})

describe('a stopped run holding for the window', () => {
  /**
   * **Left alone on purpose.** A hold ends when the five-hour window resets,
   * and Decision 66 puts one `continue` into each pane that survived it. Cutting
   * the hold short would strand exactly the work a stop promises to leave alone:
   * the tasks are still there, and nothing would ever prompt them again.
   */
  const held = stopped({
    ...inFlight,
    phase: 'holding',
    holdUntil: instant(NOW + mins(90)),
  })

  it('keeps holding, so the work in flight is continued rather than stranded', () => {
    expect(decide(held, NOW).phase).toBe('holding')
  })
})

describe('a stopped run holding with nothing in flight', () => {
  /**
   * 26 September: `2026-09-26-noon` held to its 11 PM deadline with every row
   * run and nothing running. There is no pane to continue, so the stop is the
   * hold's end, the way a deadline passing is.
   */
  const held = stopped({
    phase: 'holding',
    holdUntil: instant(NOW + mins(90)),
  })

  it('settles rather than holding to the instant it held for', () => {
    expect(held.running).toEqual([])
    expect(decide(held, NOW).phase).toBe('settling')
  })
})
