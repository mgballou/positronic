import { runnerSpend } from '../../../packages/deciding/src/calibrate.js'
import type { Spend } from '../../../packages/deciding/src/calibrate.js'
import { queueView } from '../../../packages/deciding/src/event.js'
import type { Instant, PaneId, RunState, TaskId } from '../../../packages/deciding/src/index.js'
import { dollars } from '../../../packages/deciding/src/primitives.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { chosenAgentAt } from './dispatch.js'
import { sessionCostOf } from './usage-meter.js'

type Start = { pane: PaneId; index: number }

/** A sentinel can remove the running row before the meter sees its pane, even on the first tick. */
export function taskSpendFor(log: EventLog, readDrop: (pane: PaneId) => Promise<string | null>) {
  const starts = new Map<TaskId, Start>()
  let lastRows = ''
  return async (state: RunState, now: Instant): Promise<number> => {
    const finished = queueView(state).filter(row => row.kind === 'resolved')
    if (finished.length === 0) return 0
    const rows = JSON.stringify([finished.map(row => row.task.id), state.running.map(row => row.pane)])
    if (rows !== lastRows) {
      const owners = new Map<PaneId, TaskId>()
      starts.clear()
      for (const event of await log.events()) {
        if (event.kind !== 'task.started' && event.kind !== 'task.adopted') continue
        const prior = owners.get(event.pane)
        if (prior !== undefined && starts.get(prior)?.pane === event.pane) starts.delete(prior)
        owners.set(event.pane, event.task)
        starts.set(event.task, { pane: event.pane, index: event.kind === 'task.started' ? event.chainIndex ?? 0 : 0 })
      }
      lastRows = rows
    }
    let count = 0
    for (const { task } of finished) {
      const start = starts.get(task.id)
      const runner = chosenAgentAt(task, state, start?.index ?? 0).kind ?? state.taskKind ?? 'claude'
      const payload = start === undefined ? null : await readDrop(start.pane)
      const cost = payload === null ? null : sessionCostOf(payload)
      const spend: Spend = cost === null
        ? runnerSpend(runner, now) ?? { kind: 'unmeasured', why: payload === null ? 'No session status available' : 'No valid session dollar total' }
        : { kind: 'measured', from: 'pane', dollars: dollars(cost.dollars), at: now }
      const known = state.spend.find(row => row.task === task.id)?.spend
      if (known !== undefined && (spend.kind === 'unmeasured' || (known.kind === 'measured' && spend.dollars <= known.dollars))) continue
      await log.append({ kind: 'cost.measured', task: task.id, at: now, spend })
      count++
    }
    return count
  }
}
