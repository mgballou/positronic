/**
 * F-48 — one recap per run, written at the cutoff.
 *
 * The midnight run of 25 August reached `Reporting` at 01:29 with six hours of
 * window and $14.40 left, and rendered a recap at 01:31. The `queue-empty` ask
 * went out at 01:24 into a pane that was mid-turn; two `prompt.undelivered`
 * events recorded it, the question was never re-put, and the daemon advanced on
 * a timeout. It stayed alive and logged `queue.edited` fourteen times between
 * 01:38 and 01:40 — but a run in `Reporting` cannot dispatch, so a night with
 * five ready tasks sat still until morning.
 *
 * His rule, 01:41: *"we should not be writing a recap at 130 in the morning in
 * any circumstances. when the queue empties, it should trigger you to keep
 * filling it to result in one recap being generated. if it is greater than 1hr
 * between the current time and the deadline, more work should be generated …
 * the daemon being still alive is correct, you writing a recap before adding
 * more tasks is incorrect."*
 *
 * Three things, and the third is the one that bit.
 */

import { describe, expect, it } from 'vitest'

import type { Event, Instant, PromptKind, RunSeed, RunState, Task } from '../src/index.js'
import {
  EMPTY_RUN_STATE,
  REFILL_MARGIN,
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

const RUN = runId('2026-08-25-midnight')
const NOW = instant(Date.UTC(2026, 7, 25, 5, 24, 0))
const DEADLINE = instant(Date.UTC(2026, 7, 25, 12, 0, 0))
const THE_ASSISTANT = agentName('atlas')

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

const phaseOf = (state: RunState, now: Instant = NOW) => decide(state, now).phase

const prompts = (state: RunState, now: Instant = NOW): readonly PromptKind[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

/** The daemon's own record of an ask that did not land, folded as it is logged. */
const lost = (at: Instant, prompt: PromptKind = 'queue-empty'): Event =>
  ({
    at,
    kind: 'prompt.undelivered',
    prompt,
    to: THE_ASSISTANT,
    why: `${THE_ASSISTANT} was mid-turn through 3 resends`,
    origin: { kind: 'machine' },
  }) as never

const landed = (at: Instant, prompt: PromptKind = 'queue-empty'): Event =>
  ({
    at,
    kind: 'prompt.sent',
    prompt,
    to: THE_ASSISTANT,
    origin: { kind: 'machine' },
    causedBy: null,
  }) as never

const after = (events: readonly Event[], from: RunState): RunState => replay(events, from)

/* ------------------------------------------------- one: the transition -- */

describe('an emptied queue more than an hour from the deadline', () => {
  const empty = run({ phase: 'feed-queue', queue: [] })

  it('waits rather than reporting', () => {
    expect(phaseOf(empty)).toBe('feed-queue')
  })

  it('is still waiting on the tick after that, and the one after', () => {
    expect(phaseOf(empty, instant(NOW + mins(30)))).toBe('feed-queue')
    expect(phaseOf(empty, instant(NOW + mins(60)))).toBe('feed-queue')
  })

  it('reports once the margin closes, so the wait ends by itself', () => {
    expect(phaseOf(empty, instant(DEADLINE - REFILL_MARGIN))).toBe('reporting')
  })

  it('asks for work while it waits', () => {
    expect(prompts(empty)).toContain('queue-empty')
  })

  it('asks for none inside the last hour, because none could start', () => {
    expect(prompts(empty, instant(DEADLINE - mins(20)))).toEqual([])
  })
})

/* ---------------------------------------------------- two: the re-ask -- */

describe('a queue-empty ask the assistant was too busy to take', () => {
  const empty = run({ phase: 'feed-queue', queue: [] })

  it('is asked again on the next tick', () => {
    const state = after([lost(NOW)], empty)
    expect(prompts(state, instant(NOW + mins(1)))).toContain('queue-empty')
  })

  /** Two undelivered and no re-ask is exactly what ended the 25 August night. */
  it('is asked again after two losses, not consumed', () => {
    const state = after([lost(NOW), lost(instant(NOW + mins(1)))], empty)
    expect(state.asked['queue-empty']).toEqual({ since: NOW, asks: 2, landed: 0 })
    expect(prompts(state, instant(NOW + mins(2)))).toContain('queue-empty')
  })

  it('stops being asked once it lands, so the run waits for an answer', () => {
    const state = after([lost(NOW), landed(instant(NOW + mins(1)))], empty)
    expect(prompts(state, instant(NOW + mins(2)))).toEqual([])
    expect(phaseOf(state, instant(NOW + mins(2)))).toBe('feed-queue')
  })

  /** F-52 — every kind is counted now, and each is counted apart from the rest. */
  it('counts each question apart from the others', () => {
    const state = after([lost(NOW, 'build-recap')], empty)
    expect(state.asked['queue-empty']).toBeUndefined()
    expect(state.asked['build-recap']).toEqual({ since: NOW, asks: 1, landed: 0 })
  })

  /** A queue that arrived is the question answered, so the next empty asks fresh. */
  it('is open again after the queue moves', () => {
    const state = after(
      [
        landed(NOW),
        { at: instant(NOW + mins(2)), kind: 'queue.loaded', tasks: [READY] } as never,
      ],
      empty,
    )
    expect(state.asked['queue-empty']).toBeUndefined()
  })
})

/* ------------------------------------------- three: the refill that lands -- */

describe('a queue that refills while the run is reporting', () => {
  const reporting = run({ phase: 'reporting', queue: [READY] })

  it('dispatches rather than logging the edit and doing nothing', () => {
    expect(phaseOf(reporting)).toBe('feed-queue')
  })

  it('requires the refill guard to return from Reporting to the queue', () => {
    expect(decide(reporting, NOW).phase).toBe('feed-queue')
    expect(decide({ ...reporting, refill: false }, NOW).phase).toBe('reporting')
  })

  it('does not publish on the way past', () => {
    expect(prompts(reporting)).toEqual([])
  })

  /** One recap per run. A run that has written one does not go back for work. */
  it('is ignored once the recap exists', () => {
    const published = run({
      phase: 'reporting',
      queue: [READY],
      recap: { at: NOW, delivered: false, answered: false } as never,
    })
    expect(phaseOf(published)).toBe('reporting')
  })

  it('is ignored inside the last hour, where nothing could start anyway', () => {
    expect(phaseOf(reporting, instant(DEADLINE - mins(20)))).toBe('reporting')
  })

  it('is ignored by a lane that does not refill', () => {
    const scoped: RunState = { ...reporting, refill: false }
    expect(phaseOf(scoped)).toBe('reporting')
  })
})
