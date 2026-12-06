/**
 * F-47 — whether an emptied queue is a question or an ending, and when the
 * asking stops.
 *
 * His rule, 25 August: *"a run refilling itself is toggleable, and needs a
 * cutoff. overnight runs always refill themselves and the cutoff should be
 * timed around what was previously said. for an 8 am recap, the cutoff has to
 * come and then the recap is written against what is finished and has a
 * listing of what will complete. recap does not need to be updated down the
 * line."*
 *
 * The cutoff needs no second field. §6.5 already makes the deadline govern what
 * may *start*, and refilling is starting — so an overnight lane asks all night
 * and stops at `08:00`.
 *
 * Six probe runs in a row asked and got the same answer, because a run scoped
 * to a fixed set of tasks has nothing to refill with.
 */

import { describe, expect, it } from 'vitest'

import type { Instant, RunSeed, RunState } from '../src/index.js'
import {
  EMPTY_RUN_STATE,
  costPerPoint,
  decide,
  instant,
  laneId,
  mins,
  percent,
  recapDataFor,
  runId,
  taskId,
  zone,
} from '../src/index.js'

const NOW = instant(Date.UTC(2026, 7, 25, 4, 0, 0))
const DEADLINE = instant(Date.UTC(2026, 7, 25, 12, 0, 0))
const PAST = instant(Date.UTC(2026, 7, 25, 13, 0, 0))

const seed = (refill: boolean): RunSeed => ({
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 2,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill,
})

const emptyAt = (refill: boolean): RunState => ({
  ...EMPTY_RUN_STATE(seed(refill)),
  runId: runId('2026-08-25-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  phase: 'armed',
})

const asks = (state: RunState, now: Instant): boolean =>
  decide(state, now).commands.some((c) => c.kind === 'wake' && c.prompt === 'queue-empty')

describe('an emptied queue', () => {
  it('is a question when the lane refills', () => {
    expect(asks(emptyAt(true), NOW)).toBe(true)
  })

  it('is an ending when it does not', () => {
    expect(asks(emptyAt(false), NOW)).toBe(false)
  })

  /** The cutoff. An overnight lane asks all night and stops at its deadline. */
  it('stops being a question once the deadline has passed', () => {
    expect(asks(emptyAt(true), PAST)).toBe(false)
  })

  it('is an ending at the deadline itself, not one tick after', () => {
    expect(asks(emptyAt(true), DEADLINE)).toBe(false)
  })
})

describe('the recap written at the cutoff', () => {
  const running = (): RunState => ({
    ...emptyAt(true),
    running: [
      {
        task: { id: taskId('slow'), budget: 4, minutes: mins(90), lock: null, brief: 'b.md' },
        pane: 'wA:p1',
        since: NOW,
      } as never,
    ],
  })

  /**
   * §6.5 governs what may start and never what must finish, so a night that
   * stops asking still has work in flight. Reporting it as absent would be a
   * lie.
   */
  it('lists what is still going', () => {
    const data = recapDataFor(running())
    expect(data.stillGoing.map((s) => String(s.task))).toEqual(['slow'])
  })

  /** §5.2's backstop rather than a prediction: the latest it can still be going. */
  it('says when each is budgeted to finish', () => {
    const data = recapDataFor(running())
    expect(data.stillGoing[0]?.by).toBe(NOW + mins(90))
    expect(data.stillGoing[0]?.since).toBe(NOW)
  })

  it('says so plainly when nothing is', () => {
    expect(recapDataFor(emptyAt(true)).stillGoing).toEqual([])
  })
})
