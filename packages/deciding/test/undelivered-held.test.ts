/**
 * F-52 — a prompt she never received is still outstanding.
 *
 * The midnight run of 26 August raised `harness-unreachable` 84 times and
 * recorded `prompt.undelivered` 87: 84 `queue-empty`, 2 `feed-queue`, one
 * `harness-unreachable`. Against that, one `queue-empty` ever landed. So the
 * run asked *what should I run?* eighty-five times, got through once, and spent
 * the night with an unstarted queue.
 *
 * Two defects in one log, and they pull opposite ways.
 *
 * **Eighty-four is not persistence.** F-49 re-offers `queue-empty` while
 * nothing has landed, and nothing bounded it, so a pane that did not exist was
 * asked all night. `RESEND_CAP` is the bound: three, then the question stops
 * and stays in `undelivered`, where the recap says it.
 *
 * **One is not enough.** The `harness-unreachable` escalation was put once,
 * never delivered, and never put again — `fault.escalated` counts what the run
 * *decided* to ask, so one undelivered ask left `Escalating` waiting for ever
 * on an answer to a question nobody had heard.
 *
 * What holds a prompt is the state the run already keeps, not a redelivery
 * queue: every ask is counted against how many landed, and the predicate that
 * raised the question is re-read every tick. A `queue-empty` a refilled queue
 * has since answered is void and is not asked again — that is
 * `retry-retests-its-predicate`, and it is why nothing here stores an intent.
 */

import { describe, expect, it } from 'vitest'

import type { Event, Instant, PromptKind, RunSeed, RunState, Task } from '../src/index.js'
import {
  EMPTY_RUN_STATE,
  RESEND_CAP,
  agentName,
  costPerPoint,
  decide,
  instant,
  laneId,
  mins,
  percent,
  replay,
  runId,
  taskId,
  zone,
} from '../src/index.js'

const RUN = runId('2026-08-26-midnight')
const NOW = instant(Date.UTC(2026, 7, 26, 5, 0, 0))
const DEADLINE = instant(Date.UTC(2026, 7, 26, 12, 0, 0))
const THE_ASSISTANT = agentName('atlas')
const tick = (n: number): Instant => instant(NOW + mins(n))

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 2,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill: true,
}

const READY: Task = {
  id: taskId('ready'),
  budget: 4,
  minutes: mins(30),
  lock: null,
  brief: 'briefs/ready.md',
} as never

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: RUN,
  lane: laneId('midnight'),
  title: 'midnight',
  ...over,
})

const prompts = (state: RunState, now: Instant): readonly PromptKind[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

/** M4-03's half: no pane answers to her, so nothing goes out. */
const lost = (at: Instant, prompt: PromptKind): Event =>
  ({
    at,
    kind: 'prompt.undelivered',
    prompt,
    to: THE_ASSISTANT,
    why: `no pane answers to ${THE_ASSISTANT}`,
    origin: { kind: 'machine' },
  }) as never

/** The pane is back, and the harness accepted it. */
const landed = (at: Instant, prompt: PromptKind): Event =>
  ({
    at,
    kind: 'prompt.sent',
    prompt,
    to: THE_ASSISTANT,
    origin: { kind: 'machine' },
    causedBy: null,
  }) as never

const escalated = (at: Instant, prompt: PromptKind): Event =>
  ({
    at,
    kind: 'fault.escalated',
    prompt,
    origin: { kind: 'machine' },
    causedBy: null,
  }) as never

const after = (events: readonly Event[], from: RunState): RunState => replay(events, from)

/* ------------------------------------- one: the pane comes back, it arrives -- */

describe('a queue-empty ask that did not reach her', () => {
  const empty = run({ phase: 'feed-queue', queue: [] })

  it('is put again on the next tick, so the tick the pane answers is the tick it lands', () => {
    const state = after([lost(NOW, 'queue-empty')], empty)
    expect(prompts(state, tick(1))).toContain('queue-empty')
  })

  it('stops once it lands, because the run is now waiting on the answer', () => {
    const state = after([lost(NOW, 'queue-empty'), landed(tick(1), 'queue-empty')], empty)
    expect(prompts(state, tick(2))).not.toContain('queue-empty')
  })

  it('is counted both ways, so re-asked is a number and not a hope', () => {
    const state = after([lost(NOW, 'queue-empty'), landed(tick(1), 'queue-empty')], empty)
    expect(state.asked['queue-empty']).toEqual({ since: NOW, asks: 2, landed: 1 })
  })
})

/* ------------------------------ two: the predicate cleared, so it does not -- */

describe('a queue-empty ask a refilled queue has since answered', () => {
  const empty = run({ phase: 'feed-queue', queue: [] })

  /**
   * The bug `retry-retests-its-predicate` names. The question was *what should
   * I run?* and a loaded queue is the answer arriving another way, so putting
   * it again would ask her something the run already knows.
   */
  it('is not put again, because the question is void', () => {
    const state = after(
      [
        lost(NOW, 'queue-empty'),
        { at: tick(1), kind: 'queue.loaded', tasks: [READY] } as never,
      ],
      empty,
    )
    expect(prompts(state, tick(2))).not.toContain('queue-empty')
  })

  it('dispatches the work instead', () => {
    const state = after(
      [
        lost(NOW, 'queue-empty'),
        { at: tick(1), kind: 'queue.loaded', tasks: [READY] } as never,
      ],
      empty,
    )
    expect(decide(state, tick(2)).phase).toBe('dispatching')
  })

  it('forgets the count, so the next empty queue asks fresh', () => {
    const state = after(
      [
        lost(NOW, 'queue-empty'),
        { at: tick(1), kind: 'queue.loaded', tasks: [READY] } as never,
      ],
      empty,
    )
    expect(state.asked['queue-empty']).toBeUndefined()
  })
})

/* ----------------------------------------- three: the cap, which is the night -- */

describe('a pane that is never coming back', () => {
  const empty = run({ phase: 'feed-queue', queue: [] })
  const losses = Array.from({ length: RESEND_CAP }, (_, i) => lost(tick(i), 'queue-empty'))

  it('is asked up to the cap', () => {
    const state = after(losses.slice(0, RESEND_CAP - 1), empty)
    expect(prompts(state, tick(RESEND_CAP))).toContain('queue-empty')
  })

  /** Eighty-four asks into a pane that does not exist is the night this ends. */
  it('is not asked past it', () => {
    const state = after(losses, empty)
    expect(prompts(state, tick(RESEND_CAP + 1))).not.toContain('queue-empty')
  })

  it('leaves every attempt in undelivered, where the recap says it', () => {
    const state = after(losses, empty)
    expect(state.undelivered).toHaveLength(RESEND_CAP)
  })
})

/* ---------------------------------- four: the escalation nobody ever heard -- */

describe('an escalation whose prompt did not reach her', () => {
  const escalating = run({ phase: 'escalating' })
  const asked = [escalated(NOW, 'harness-unreachable'), lost(NOW, 'harness-unreachable')]

  it('is put again rather than waited on for ever', () => {
    const state = after(asked, escalating)
    expect(prompts(state, tick(1))).toContain('harness-unreachable')
  })

  it('stops once it lands, because now the answer is hers to give', () => {
    const state = after([...asked, landed(tick(1), 'harness-unreachable')], escalating)
    expect(prompts(state, tick(2))).toEqual([])
  })

  it('is capped like every other question', () => {
    const state = after(
      [
        escalated(NOW, 'harness-unreachable'),
        ...Array.from({ length: RESEND_CAP }, (_, i) => lost(tick(i), 'harness-unreachable')),
      ],
      escalating,
    )
    expect(prompts(state, tick(RESEND_CAP + 1))).toEqual([])
  })

  /**
   * A kind that landed hours earlier must not count as delivered for the
   * escalation after it, or the one that never reached her is never re-put.
   */
  it('starts a fresh delivery record, so an old landing does not silence it', () => {
    const state = after(
      [
        landed(NOW, 'harness-unreachable'),
        escalated(tick(30), 'harness-unreachable'),
        lost(tick(30), 'harness-unreachable'),
      ],
      escalating,
    )
    expect(prompts(state, tick(31))).toContain('harness-unreachable')
  })
})
