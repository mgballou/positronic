import { runnerSpend } from '../../../packages/deciding/src/calibrate.js'
import type { ModelReading, Spend } from '../../../packages/deciding/src/calibrate.js'
import { queueView } from '../../../packages/deciding/src/event.js'
import type { Instant, PaneId, RunState, TaskId } from '../../../packages/deciding/src/index.js'
import { dollars } from '../../../packages/deciding/src/primitives.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { chosenAgentAt } from './dispatch.js'
import { sessionCost, statusPayload } from './usage-meter.js'

type Fields = Record<string, unknown>
const object = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const tokens = (n: unknown): n is number => valid(n) && Number.isSafeInteger(n)

function reading(model: string | null, fields: Fields): ModelReading[] {
  const input = fields.inputTokens ?? fields.input_tokens ?? fields.total_input_tokens
  const output = fields.outputTokens ?? fields.output_tokens ?? fields.total_output_tokens
  const read = fields.cacheReadInputTokens ?? fields.cache_read_input_tokens
  const write = fields.cacheCreationInputTokens ?? fields.cache_creation_input_tokens
  const cost = fields.costUSD ?? fields.cost_usd
  const figures = {
    ...(tokens(input) ? { inputTokens: input } : {}),
    ...(tokens(output) ? { outputTokens: output } : {}),
    ...(tokens(read) ? { cacheReadTokens: read } : {}),
    ...(tokens(write) ? { cacheWriteTokens: write } : {}),
    ...(model !== null && valid(cost) ? { dollars: dollars(cost) } : {}),
  }
  return Object.keys(figures).length ? [{ model, ...figures }] : []
}

/** The current model cannot identify who earned cumulative context-window counters. */
export function taskReading(payload: string | null, runner: string, at: Instant): Spend {
  const data = payload === null ? null : statusPayload(payload)
  const usage = data?.modelUsage ?? data?.model_usage
  const entries = object(usage) ? Object.entries(usage) : []
  const models = entries.flatMap(([name, value]) => name.trim() && object(value) ? reading(name, value) : [])
  if (models.length === 0 && object(data?.context_window)) models.push(...reading(null, data.context_window))
  const cost = data === null ? null : sessionCost(data)
  const sum = models.reduce((total, row) => total + (row.dollars ?? 0), 0)
  const complete = entries.length > 0 && entries.length === models.length && models.every(row => row.dollars !== undefined)
  const total = cost?.dollars ?? (complete && valid(sum) ? sum : null)
  if (total !== null) return { kind: 'measured', from: 'pane', dollars: dollars(total), at, models }
  const why = payload === null ? 'No session status available' : 'No valid session dollar total'
  return { ...(runnerSpend(runner, at) ?? { kind: 'unmeasured', why }), models }
}

function tokenCount(spend: Spend): number {
  return (spend.models ?? []).reduce((n, row) => n + (row.inputTokens ?? 0) + (row.outputTokens ?? 0)
    + (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0), 0)
}

function grew(known: Spend, next: Spend): boolean {
  if (known.kind === 'measured') return next.kind === 'measured' && next.dollars > known.dollars
  return next.kind === 'measured' || tokenCount(next) > tokenCount(known)
}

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
      const spend = taskReading(payload, runner, now)
      const known = state.spend.find(row => row.task === task.id)?.spend
      if (known !== undefined && !grew(known, spend)) continue
      await log.append({ kind: 'cost.measured', task: task.id, at: now, spend })
      count++
    }
    return count
  }
}
