import { describe, expect, it } from 'vitest'

import type { RunSeed, RunState } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { completionOf, costPerPoint, decide, instant, mins, percent, taskId, zone } from '../../../packages/deciding/src/index.js'
import { QueueRowSchema } from '../../../packages/records/src/schema.js'
import { patchFrom, taskFrom } from '../src/inputs.js'

/** a queue row's `minutes` is minutes. The core reads `Task.minutes` as milliseconds. */

const NOW = instant(1_787_461_650_000)

const seed: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const rowOf = (id: string, minutes: number) => QueueRowSchema.parse({
  id, budget: 5, minutes, lock: null, brief: 'queue/briefs/x.md',
})

const dispatching = (queue: RunState['queue'], deadline: number): RunState => ({
  ...EMPTY_RUN_STATE(seed), phase: 'dispatching', queue, deadline: instant(deadline), readings: [],
})

const startedIds = (state: RunState): readonly string[] =>
  decide(state, NOW).commands.flatMap((command) => command.kind === 'start-task' ? [String(command.task)] : [])

describe('a queue row loaded through taskFrom', () => {
  it('carries its minutes as milliseconds', () => {
    expect(taskFrom(rowOf('long-row', 240)).minutes).toBe(mins(240))
    expect(taskFrom(rowOf('long-row', 240)).minutes).toBe(14_400_000)
  })

  it('is refused when the deadline cannot hold it, and starts when it can', () => {
    const long = taskFrom(rowOf('long-row', 240))
    const tight = dispatching([long], NOW + mins(180))
    expect(startedIds(tight)).toEqual([])
    const [first] = decide(tight, NOW).events
    expect(first?.kind === 'run.no_room' && first.why).toBe('past-the-deadline')

    expect(startedIds(dispatching([long], NOW + mins(240)))).toEqual(['long-row'])
    expect(startedIds(dispatching([long], NOW + mins(300)))).toEqual(['long-row'])
  })

  it('has its backstop fall minutes after the start', () => {
    const id = taskId('long-row')
    const started = instant(NOW)
    const run = {
      idleSpan: mins(20),
      queue: [taskFrom(rowOf('long-row', 240))],
      started: [id],
      running: [{ task: { id }, since: started }],
      signals: [],
    }
    const at = (minutesAfterStart: number) => instant(started + mins(minutesAfterStart))
    expect(completionOf(id, [], run, at(239)).kind).toBe('held')
    expect(completionOf(id, [], run, at(241)).kind).toBe('abandoned')
  })
})

describe('an amend through patchFrom', () => {
  it('carries its minutes as milliseconds', () => {
    expect(patchFrom({ minutes: 240 }).minutes).toBe(mins(240))
  })
})
