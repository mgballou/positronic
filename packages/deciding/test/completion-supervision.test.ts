import { describe, expect, it } from 'vitest'

import busyLoop from './fixtures/supervision-wired/busy-loop.json' with { type: 'json' }
import movingPastMinutes from './fixtures/supervision-wired/moving-past-minutes.json' with { type: 'json' }
import oldLog from './fixtures/supervision-wired/old-log.json' with { type: 'json' }
import sameAction from './fixtures/supervision/same-action.json' with { type: 'json' }
import sameError from './fixtures/supervision/same-error.json' with { type: 'json' }
import oldState from './fixtures/supervision/old-state.json' with { type: 'json' }
import sameCheck from './fixtures/supervision/same-check.json' with { type: 'json' }
import flatScreenshots from './fixtures/supervision/flat-screenshots.json' with { type: 'json' }
import noProgressWindow from './fixtures/supervision/no-progress-window.json' with { type: 'json' }
import { completionOf, quietOf } from '../src/completion.js'
import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import { eventId, instant, mins, ruleId, taskId, zone, costPerPoint, percent } from '../src/primitives.js'
import type { Origin } from '../src/queue.js'
import type { Observation } from '../src/supervision.js'

const TASK = taskId('supervised-row')
const OLD_TASK = taskId('old-task')
const start = instant(1_800_000_000_000)
const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }
const SEED: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85),
  deadline: null, concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const run = (over: object = {}) => ({
  idleSpan: mins(20),
  queue: [{ id: TASK, minutes: mins(1) }],
  started: [TASK],
  running: [{ task: { id: TASK }, since: start }],
  signals: [{ task: TASK, signals: [{ kind: 'went-working' as const, at: start }] }],
  ...over,
})

describe('completion supervision replays', () => {
  it.each([
    ['same action', sameAction, 'careful'],
    ['same error', sameError, 'normal'],
    ['old state', oldState, 'careful'],
    ['same check', sameCheck, 'normal'],
    ['flat screenshot', flatScreenshots, 'careful'],
    ['no progress window', noProgressWindow, 'normal'],
  ] as const)('routes a %s replay through every staged response', (_name, fixture, level) => {
    const observations = fixture as Observation[]
    const decisions = ([0, 1, 2, 3] as const).map((stage) =>
      completionOf(TASK, [], run({
        supervision: { observations, level, stage, stepUpChain: ['opus-high'] },
      }), instant(start + mins(2))),
    )

    expect(decisions.map((decision) => decision.kind)).toEqual([
      'status-check',
      'approach-change',
      ...(level === 'careful' ? ['task.stuck'] : ['model-step-up']),
      'task.stuck',
    ])
  })

  it('routes a busy loop through completion stages until it records task.stuck', () => {
    const observations = busyLoop as Observation[]
    const decisions = ([0, 1, 2, 3] as const).map((stage) =>
      completionOf(TASK, [], run({
        supervision: { observations, level: 'normal', stage, stepUpChain: ['opus-high'] },
      }), instant(start + mins(2))),
    )

    expect(decisions.map((decision) => decision.kind)).toEqual([
      'status-check',
      'approach-change',
      'model-step-up',
      'task.stuck',
    ])
  })

  it('continues a row that is making progress after its planned minutes', () => {
    const decision = completionOf(TASK, [], run({
      supervision: { observations: movingPastMinutes as Observation[], level: 'normal', stage: 0 },
    }), instant(start + mins(2)))
    expect(decision.kind).toBe('moving')
  })

  it('still nudges and abandons a silent row', () => {
    const quietRun = run({ signals: [{ task: TASK, signals: [{ kind: 'went-working' as const, at: start }] }] })
    expect(quietOf(TASK, quietRun, instant(start + mins(20)), false).kind).toBe('nudge')
    expect(quietOf(TASK, { ...quietRun, nudged: [{ task: TASK, at: instant(start + mins(20)) }] }, instant(start + mins(41)), false).kind).toBe('abandon')
  })

  it('replays a legacy log that has none of the supervision events', () => {
    const events = oldLog.map((entry, index) => ({
      ...entry,
      id: eventId(`old-event-${index}`),
      at: instant(entry.at),
      origin: ORIGIN,
      causedBy: null,
      task: OLD_TASK,
    })) as Event[]
    const state = replay(events, EMPTY_RUN_STATE(SEED))
    expect(state.nudged).toEqual([{ task: OLD_TASK, at: instant(2) }])
  })
})
