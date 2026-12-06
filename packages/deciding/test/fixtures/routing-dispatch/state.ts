import { EMPTY_RUN_STATE } from '../../../src/event.js'
import type { RunState } from '../../../src/event.js'
import { costPerPoint, dollars, instant, mins, percent, taskId, zone } from '../../../src/primitives.js'
import type { Task } from '../../../src/queue.js'

export const NOW = instant(1_787_461_650_000)

export const routeTask = (overrides: Partial<Task> = {}): Task => ({
  id: taskId('route-dispatch'),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/briefs/route-dispatch.md',
  workKind: 'lookup',
  ...overrides,
})

export const unroutedTask = (): Task => {
  const { workKind: _workKind, ...task } = routeTask()
  return task
}

export const dispatchState = (task: Task): RunState => ({
  ...EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_486_400_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  }),
  phase: 'dispatching',
  queue: [task],
})
