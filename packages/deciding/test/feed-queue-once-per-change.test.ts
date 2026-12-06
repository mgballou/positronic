/**
 * **`feed-queue` goes out when a start leaves a slot that runnable work could
 * use, and not when a start fills the last one.**
 *
 * His words, 27 September 1:06 PM: *"We are still having the same prompt fire
 * twice."* Run `2026-09-27-noon` put `feed-queue` to the desk 28 times by
 * 1:05 PM, 18 sent and 10 undelivered as `stalled`, and every one came while
 * all five `claude` slots were busy and the daemon was starting rows itself.
 *
 * The log shows the loop. `amara-curls-and-eye-corner` waited on
 * `after: [amara-body-rig]`, which finished at 11:07, and it sat behind
 * earlier rows in the queue until 13:15. On each retirement that freed a slot,
 * `unblockedByTheWorld` asked whether that row, **tested alone**, could take
 * the slot. It could, so `Dispatching` handed the tick to `FeedQueue`. There the
 * pass gave the slot to an earlier row and refused the rest `at-the-lane-cap`,
 * because the lane's `concurrency` of 5 equals the `claude` pool's and the lane
 * cap is tested first. The guard `everyRowLeftWaitsOnAPool`,
 * counted only pool caps, so it read `false` and the prompt went out. The row
 * it was about stayed pending, and the next retirement did it again.
 *
 * The shape below is that lane: five `claude` slots, all busy, ten rows on
 * `claude`, one of them waiting on a finished row, and a retirement every few
 * ticks that the daemon refills.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Event, EventDraft, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { Instant } from '../src/primitives.js'
import {
  agentName,
  clockFace,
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
import type { Task } from '../src/queue.js'
import { reduce } from '../src/reduce.js'

const NOW = instant(1_790_520_722_721)
const TICK = 25_000

/** A readable five-hour window with plenty of room, so nothing here turns on money. */
const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('3:00pm'),
    readAt: NOW,
    source: paneId('w1C3:p1'),
    paneState: 'working' as const,
  },
]

/** The noon lane as it ran: five slots in the lane, five in `claude`. */
const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(600)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  pools: {
    claude: { concurrency: 5, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  },
}

const row = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  ...over,
})

/** The row whose `after` a finished row met, queued behind the rest. */
const DONE = taskId('amara-body-rig')
const WAITED = row('amara-curls-and-eye-corner', {
  preconditions: [{ kind: 'after', tasks: [DONE] }],
})

const BUSY = ['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => row(id))
const READY = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'].map((id) => row(id))

const working = (task: Task) => ({
  task,
  pane: paneId(`${task.id}:pane`),
  since: NOW,
  pool: 'claude',
  chainIndex: 0,
  waitedSeconds: 0,
})

const lane = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue: [...BUSY, ...READY, WAITED],
  started: BUSY.map((t) => t.id),
  running: BUSY.map(working),
  world: { ...EMPTY_RUN_STATE(SEED).world, finished: [DONE] },
  ...over,
})

let seq = 0
const stamped = (draft: EventDraft): Event => {
  seq += 1
  return { ...draft, id: eventId(String(seq).padStart(12, '0')) }
}

const BY_THE_DAEMON = { kind: 'core' as const, rule: ruleId('the-state-machine') }

/**
 * One tick, folded the way the daemon folds it: the core's own drafts, the
 * phase it entered, a `task.started` for each start, and a `prompt.sent` for
 * each wake. Returns the next state and the prompts this tick put.
 */
function tick(state: RunState, now: Instant): { state: RunState; prompts: readonly string[] } {
  const out = decide(state, now)
  let next = out.events.reduce((s, d) => reduce(s, stamped({ ...d, at: now })), state)
  if (out.phase !== next.phase) {
    next = reduce(
      next,
      stamped({
        at: now,
        kind: 'phase.entered',
        phase: out.phase,
        from: next.phase,
        origin: BY_THE_DAEMON,
        causedBy: null,
      }),
    )
  }
  const prompts: string[] = []
  for (const c of out.commands) {
    if (c.kind === 'start-task') {
      next = reduce(
        next,
        stamped({
          at: now,
          kind: 'task.started',
          task: c.task,
          pane: paneId(`${c.task}:pane`),
          ...(c.pool === undefined ? {} : { pool: c.pool }),
          ...(c.chainIndex === undefined ? {} : { chainIndex: c.chainIndex }),
          ...(c.waitedSeconds === undefined ? {} : { waitedSeconds: c.waitedSeconds }),
          origin: BY_THE_DAEMON,
          causedBy: null,
        }),
      )
    }
    if (c.kind === 'wake') {
      prompts.push(c.prompt)
      next = reduce(
        next,
        stamped({
          at: now,
          kind: 'prompt.sent',
          prompt: c.prompt,
          to: agentName('the-assistant'),
          slots: {},
          origin: BY_THE_DAEMON,
          causedBy: null,
        }),
      )
    }
  }
  return { state: next, prompts }
}

/** The oldest running row writes its sentinel, which frees its slot. */
function retireOne(state: RunState, now: Instant): RunState {
  const oldest = state.running[0]
  if (oldest === undefined) return state
  return reduce(
    state,
    stamped({
      at: now,
      kind: 'sentinel.seen',
      task: oldest.task.id,
      seenAt: now,
      outcome: 'done',
      next: null,
    }),
  )
}

/** `rounds` retirements, each followed by `ticks` ticks. Every prompt put, in order. */
function run(
  start: RunState,
  rounds: number,
  ticks: number,
): { state: RunState; prompts: string[] } {
  let state = start
  let now = NOW
  const prompts: string[] = []
  for (let r = 0; r < rounds; r += 1) {
    state = retireOne(state, now)
    for (let t = 0; t < ticks; t += 1) {
      now = instant(now + TICK)
      const out = tick(state, now)
      state = out.state
      prompts.push(...out.prompts)
    }
  }
  return { state, prompts }
}

const feedQueues = (prompts: readonly string[]): number =>
  prompts.filter((p) => p === 'feed-queue').length

describe('five busy claude slots and ten rows waiting on them', () => {
  it('refills each freed slot itself', () => {
    const { state } = run(lane(), 4, 3)
    expect(state.running).toHaveLength(5)
  })

  it('never puts feed-queue, since every start fills the last slot', () => {
    expect(feedQueues(run(lane(), 4, 3).prompts)).toBe(0)
  })

  it('never puts it on a tick with nothing new either', () => {
    let state = lane()
    let prompts = 0
    for (let t = 1; t <= 6; t += 1) {
      const out = tick(state, instant(NOW + t * TICK))
      state = out.state
      prompts += feedQueues(out.prompts)
    }
    expect(prompts).toBe(0)
  })

  /**
   * 13:04:40 on the same run: the pass started the one row that fit, refused
   * every other row `no-room`, and the prompt went out because nothing left
   * behind was a pool wait. The start filled the last slot all the same.
   */
  it('does not put it when the rows left behind are refused for money', () => {
    const tight = lane({
      phase: 'feed-queue',
      running: BUSY.slice(1).map(working),
      queue: [
        ...BUSY,
        row('fits', { budget: dollars(1) }),
        row('dear', { budget: dollars(900) }),
      ],
    })
    const out = decide(tight, NOW)
    expect(out.commands.filter((c) => c.kind === 'start-task')).toHaveLength(1)
    expect(feedQueues(out.commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : [])))).toBe(
      0,
    )
  })
})

describe('a start that leaves a slot free', () => {
  /** Three busy, and the only other row is the one the world just unblocked. */
  const roomy = lane({
    queue: [...BUSY.slice(0, 3), WAITED],
    started: BUSY.slice(0, 3).map((t) => t.id),
    running: BUSY.slice(0, 3).map(working),
  })

  it('puts feed-queue once, when the start leaves room in its pool', () => {
    let state = roomy
    const prompts: string[] = []
    for (let t = 1; t <= 6; t += 1) {
      const out = tick(state, instant(NOW + t * TICK))
      state = out.state
      prompts.push(...out.prompts)
    }
    expect(state.running.map((r) => r.task.id)).toContain(WAITED.id)
    expect(feedQueues(prompts)).toBe(1)
  })
})
