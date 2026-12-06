import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { resolveAgent, terminalId } from '../src/agent.js'
import type { AgentLifecycle, AgentRecord } from '../src/agent.js'
import { calibrateFrom } from '../src/calibrate.js'
import type { CalibrationSample, Spend } from '../src/calibrate.js'
import { freeRoom, remainingCommitment, runnable } from '../src/commitment.js'
import { completionOf } from '../src/completion.js'
import type { RunEvidence, SentinelIndex } from '../src/completion.js'
import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunState } from '../src/event.js'
import { headroom } from '../src/headroom.js'
import type { Headroom } from '../src/headroom.js'
import {
  agentName,
  clockFace,
  costPerPoint,
  dollars,
  hours,
  instant,
  mins,
  paneId,
  percent,
  sessionId,
  taskId,
  zone,
} from '../src/primitives.js'
import { applyEdit } from '../src/queue.js'
import type { QueueEdit, QueuedTask, Task } from '../src/queue.js'
import { recapDataFor } from '../src/recap.js'
import type { WindowReading } from '../src/window.js'
import { WINDOW_LENGTH, WINDOW_SLACK, isCurrent, resolveFace } from '../src/window.js'

const EASTERN = zone('America/New_York')
const UTC = zone('UTC')
const RATE = costPerPoint(0.39)

const anInstant = fc
  .integer({ min: 1_735_689_600, max: 1_924_991_999 })
  .map((s) => instant(s * 1000))

const aZone = fc.constantFrom(EASTERN, UTC, zone('Europe/London'), zone('Australia/Sydney'))

const aFace = fc
  .tuple(
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 0, max: 59 }),
    fc.constantFrom('am', 'pm'),
  )
  .map(([h, m, ap]) => clockFace(`${h}:${String(m).padStart(2, '0')}${ap}`))

const aPaneState = fc.constantFrom<'working' | 'idle' | 'done'>('working', 'idle', 'done')

const aReading = fc
  .tuple(
    fc.integer({ min: 0, max: 100 }),
    aFace,
    anInstant,
    fc.string({ minLength: 1, maxLength: 6 }),
    aPaneState,
  )
  .map(([pct, face, at, pane, state]): WindowReading => ({
    kind: 'reading',
    percent: percent(pct),
    resetFace: face,
    readAt: at,
    source: paneId(`w${pane.replace(/\s/g, '_')}`),
    paneState: state,
  }))

const aTask = fc
  .tuple(
    fc.string({ minLength: 1, maxLength: 8 }),
    fc.integer({ min: 0, max: 100 }),
    fc.integer({ min: 1, max: 300 }),
  )
  .map(([id, budget, minutes]): Task => ({
    id: taskId(id.replace(/\s/g, '_')),
    budget: dollars(budget),
    minutes: mins(minutes),
    lock: null,
    brief: 'queue/briefs/x.md',
  }))

describe('resolveFace lands ahead of now, and inside a day', () => {
  it('is never before now', () => {
    fc.assert(
      fc.property(aFace, anInstant, aZone, (face, now, z) => {
        expect(resolveFace(face, now, z)).toBeGreaterThanOrEqual(now)
      }),
    )
  })

  it('is never more than a day and a clock shift ahead', () => {
    fc.assert(
      fc.property(aFace, anInstant, aZone, (face, now, z) => {
        expect(resolveFace(face, now, z) - now).toBeLessThanOrEqual(hours(25))
      }),
    )
  })

  it('is the same answer twice', () => {
    fc.assert(
      fc.property(aFace, anInstant, aZone, (face, now, z) => {
        expect(resolveFace(face, now, z)).toBe(resolveFace(face, now, z))
      }),
    )
  })
})

describe('a current reading is one that resets inside the horizon', () => {
  it('never calls a reading current whose reset is past the horizon', () => {
    fc.assert(
      fc.property(aReading, anInstant, aZone, (r, now, z) => {
        if (r.kind !== 'reading') return
        if (!isCurrent(r, now, z)) return
        expect(resolveFace(r.resetFace, now, z) - now).toBeLessThanOrEqual(
          WINDOW_LENGTH + WINDOW_SLACK,
        )
      }),
    )
  })
})

describe('headroom', () => {
  it('never reports negative room', () => {
    fc.assert(
      fc.property(
        fc.array(aReading, { maxLength: 6 }),
        anInstant,
        aZone,
        (readings, now, z) => {
          const h: Headroom = headroom(readings, RATE, now, z)
          if (h.kind !== 'room') return
          expect(h.dollars).toBeGreaterThanOrEqual(0)
        },
      ),
    )
  })

  it('answers unknown whenever nothing survives', () => {
    fc.assert(
      fc.property(
        fc.array(aReading, { maxLength: 6 }),
        anInstant,
        aZone,
        (readings, now, z) => {
          if (readings.some((r) => isCurrent(r, now, z))) return
          expect(headroom(readings, RATE, now, z).kind).toBe('unknown')
        },
      ),
    )
  })

  it('reaches the same verdict whatever order the panes arrive in', () => {
    fc.assert(
      fc.property(
        fc.array(aReading, { maxLength: 6 }),
        anInstant,
        aZone,
        (readings, now, z) => {
          const forward = headroom(readings, RATE, now, z)
          const backward = headroom([...readings].reverse(), RATE, now, z)
          expect(forward.kind).toBe(backward.kind)
        },
      ),
    )
  })

  it('never reports room above the ceiling priced at the rate', () => {
    fc.assert(
      fc.property(
        fc.array(aReading, { maxLength: 6 }),
        anInstant,
        aZone,
        (readings, now, z) => {
          const h = headroom(readings, RATE, now, z)
          if (h.kind !== 'room') return
          expect(h.dollars).toBeLessThanOrEqual(85 * RATE)
        },
      ),
    )
  })
})

describe('a sentinel outranks everything run state says', () => {
  const evidence: RunEvidence = {
    idleSpan: mins(20),
    queue: [],
    started: [],
    running: [],
    signals: [],
  }

  it('finishes any task with a sentinel, whatever else is recorded', () => {
    fc.assert(
      fc.property(aTask, anInstant, anInstant, (task, seenAt, now) => {
        const sentinels: SentinelIndex = [{ task: task.id, seenAt }]
        expect(completionOf(task.id, sentinels, evidence, now).kind).toBe('finished')
      }),
    )
  })

  it('stamps the finish from when the daemon saw it, never from now', () => {
    fc.assert(
      fc.property(aTask, anInstant, anInstant, (task, seenAt, now) => {
        const c = completionOf(task.id, [{ task: task.id, seenAt }], evidence, now)
        expect(c.kind === 'finished' ? c.at : null).toBe(seenAt)
      }),
    )
  })
})

describe('what is running is already spent', () => {
  const measured = (n: number): Spend => ({
    kind: 'measured',
    dollars: dollars(n),
    from: 'transcript',
    at: instant(0),
  })

  it('never commits more than the budgets it was given', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 6 }), fc.nat({ max: 200 }), (tasks, spent) => {
        const running = tasks.map((task) => ({ task }))
        const total = tasks.reduce((n, t) => n + t.budget, 0)
        expect(remainingCommitment(running, () => measured(spent))).toBeLessThanOrEqual(total)
      }),
    )
  })

  it('never falls as spend falls', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 6 }), fc.nat({ max: 100 }), (tasks, spent) => {
        const running = tasks.map((task) => ({ task }))
        const less = remainingCommitment(running, () => measured(spent + 10))
        const more = remainingCommitment(running, () => measured(spent))
        expect(more).toBeGreaterThanOrEqual(less)
      }),
    )
  })

  it('reserves at least as much for an unmeasured spend as for any measured one', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 6 }), fc.nat({ max: 200 }), (tasks, spent) => {
        const running = tasks.map((task) => ({ task }))
        const unmeasured = remainingCommitment(running, () => ({
          kind: 'unmeasured' as const,
          why: 'the pane dropped the field',
        }))
        expect(unmeasured).toBeGreaterThanOrEqual(
          remainingCommitment(running, () => measured(spent)),
        )
      }),
    )
  })
})

describe('an unknown window proceeds', () => {
  it('lets any task run', () => {
    fc.assert(
      fc.property(
        aTask,
        fc.constantFrom('no-panes', 'all-stale', 'unparseable' as const),
        (task, why) => {
          const room = freeRoom({ kind: 'unknown', why }, dollars(0))
          expect(
            runnable(task, { finished: [], paths: [], signals: [] }, [], room, {
              now: instant(0),
              deadline: null,
            }).kind,
          ).toBe('runnable')
        },
      ),
    )
  })
})

describe('the queue is never mutated in place', () => {
  const editFor = (task: Task, which: number): QueueEdit => {
    switch (which % 3) {
      case 0:
        return { kind: 'add', task, origin: { kind: 'schedule' } }
      case 1:
        return { kind: 'drop', task: task.id, why: 'superseded', origin: { kind: 'schedule' } }
      default:
        return {
          kind: 'amend',
          task: task.id,
          patch: { budget: dollars(1) },
          origin: { kind: 'schedule' },
        }
    }
  }

  it('leaves the queue it was handed alone', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 5 }), aTask, fc.nat(), (tasks, extra, which) => {
        const queue: readonly QueuedTask[] = tasks.map((task) => ({ kind: 'pending', task }))
        const before = JSON.stringify(queue)
        applyEdit(queue, editFor(extra, which))
        expect(JSON.stringify(queue)).toBe(before)
      }),
    )
  })

  it('never edits a running task', () => {
    fc.assert(
      fc.property(aTask, (task) => {
        const queue: readonly QueuedTask[] = [
          { kind: 'running', task, pane: paneId('wA:p1'), since: instant(0) },
        ]
        const out = applyEdit(queue, {
          kind: 'amend',
          task: task.id,
          patch: { budget: dollars(999) },
          origin: { kind: 'agent', session: sessionId('s') },
        })
        expect(out.kind).toBe('rejected')
      }),
    )
  })
})

describe('the calibrator', () => {
  const aSample = fc
    .tuple(anInstant, fc.integer({ min: 0, max: 100 }), fc.nat({ max: 500 }))
    .map(([at, pct, usd]): CalibrationSample => ({
      at,
      percentSpent: percent(pct),
      dollarsSpent: dollars(usd),
    }))

  it('never fits a negative rate', () => {
    fc.assert(
      fc.property(fc.array(aSample, { maxLength: 8 }), (samples) => {
        expect(calibrateFrom(samples, RATE).dollarsPerPoint).toBeGreaterThanOrEqual(0)
      }),
    )
  })

  it('says it was seeded whenever it learned nothing', () => {
    fc.assert(
      fc.property(fc.array(aSample, { maxLength: 8 }), (samples) => {
        const fit = calibrateFrom(samples, RATE)
        if (fit.samples > 0) return
        expect(fit.dollarsPerPoint).toBe(RATE)
      }),
    )
  })
})

describe('resolving an agent', () => {
  const aLifecycle = fc.constantFrom<AgentLifecycle>('idle', 'working', 'done', 'blocked')

  const anAgent = fc.tuple(aLifecycle, anInstant).map(([state, born]): AgentRecord => ({
    name: agentName('the-assistant'),
    terminalId: terminalId(`term_${(born * 1000).toString(16)}`),
    state,
  }))

  /** The candidates: the live panes, or every pane when they are all blocked. */
  const candidatesOf = (agents: readonly AgentRecord[]): readonly AgentRecord[] => {
    const live = agents.filter((a) => a.state !== 'blocked')
    return live.length > 0 ? live : agents
  }

  it('always wakes one when any agent carries the name', () => {
    fc.assert(
      fc.property(fc.array(anAgent, { maxLength: 6 }), (agents) => {
        if (agents.length === 0) return
        expect(resolveAgent(agentName('the-assistant'), agents).kind).not.toBe('not-found')
      }),
    )
  })

  it('never prefers a blocked pane while a live one carries the name', () => {
    fc.assert(
      fc.property(fc.array(anAgent, { maxLength: 6 }), (agents) => {
        const live = agents.filter((a) => a.state !== 'blocked')
        if (live.length === 0) return
        const r = resolveAgent(agentName('the-assistant'), agents)
        if (r.kind === 'not-found') return
        expect(live.some((a) => a.terminalId === r.ref.terminalId)).toBe(true)
      }),
    )
  })

  it('carries every loser it did not wake', () => {
    fc.assert(
      fc.property(fc.array(anAgent, { maxLength: 6 }), (agents) => {
        const r = resolveAgent(agentName('the-assistant'), agents)
        if (r.kind !== 'ambiguous') return
        expect(r.alsoNamed.length + 1).toBe(candidatesOf(agents).length)
      }),
    )
  })
})

describe('decide is a table test', () => {
  const seeded = (): RunState =>
    EMPTY_RUN_STATE({
      zone: EASTERN,
      rate: RATE,
      ceiling: percent(85),
      deadline: instant(1_787_486_400_000),
      concurrency: 3,
      idleSpan: mins(20),
      recapWait: mins(10),
      refill: false,
    })

  it('gives the same answer twice', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 5 }), anInstant, (tasks, now) => {
        const state: RunState = { ...seeded(), phase: 'dispatching', queue: tasks }
        expect(decide(state, now)).toEqual(decide(state, now))
      }),
    )
  })

  it('never starts a task twice in one tick', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 5 }), anInstant, (tasks, now) => {
        const state: RunState = { ...seeded(), phase: 'dispatching', queue: tasks }
        const started = decide(state, now)
          .commands.filter((c) => c.kind === 'start-task')
          .map((c) => c.task)
        expect(new Set(started).size).toBe(started.length)
      }),
    )
  })

  it('never starts more than the concurrency cap allows', () => {
    fc.assert(
      fc.property(fc.array(aTask, { maxLength: 8 }), anInstant, (tasks, now) => {
        const state: RunState = { ...seeded(), phase: 'dispatching', queue: tasks }
        const started = decide(state, now).commands.filter((c) => c.kind === 'start-task')
        expect(started.length).toBeLessThanOrEqual(state.concurrency)
      }),
    )
  })
})

describe('a recap never disagrees with itself', () => {
  it('counts exactly what it lists', () => {
    fc.assert(
      fc.property(fc.array(fc.nat({ max: 500 }), { maxLength: 30 }), (ids) => {
        const state: RunState = {
          ...EMPTY_RUN_STATE({
            zone: EASTERN,
            rate: RATE,
            ceiling: percent(85),
            deadline: instant(1_787_486_400_000),
            concurrency: 3,
            idleSpan: mins(20),
            recapWait: mins(10),
            refill: false,
          }),
          openDecisions: ids.map((id) => ({ id })),
        }
        const recap = recapDataFor(state)
        expect(recap.counts.needsHim).toBe(recap.waiting.length)
      }),
    )
  })
})
