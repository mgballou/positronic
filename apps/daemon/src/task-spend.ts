import { isDeepStrictEqual } from 'node:util'

import { runnerSpend } from '../../../packages/deciding/src/calibrate.js'
import type { ModelReading, Spend } from '../../../packages/deciding/src/calibrate.js'
import { queueView } from '../../../packages/deciding/src/event.js'
import type { Event, EventId, Instant, PaneId, RunState, TaskId } from '../../../packages/deciding/src/index.js'
import { dollars } from '../../../packages/deciding/src/primitives.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { chosenAgentAt } from './dispatch.js'
import { sessionCost, statusPayload } from './usage-meter.js'

type Fields = Record<string, unknown>
type PaneUsage = NonNullable<Extract<Event, { kind: 'cost.measured' }>['paneUsage']>
type Reading = { spend: Spend; paneUsage: PaneUsage | undefined }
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
  return fromStatus(payload === null ? null : statusPayload(payload), runner, at).spend
}

function fromStatus(data: Fields | null, runner: string, at: Instant, previous?: Reading): { spend: Spend; paneUsage: PaneUsage } {
  const usage = data?.modelUsage ?? data?.model_usage
  const entries = object(usage) ? Object.entries(usage) : []
  const current = entries.flatMap(([name, value]) => name.trim() && object(value) ? reading(name, value) : [])
  if (current.length === 0 && object(data?.context_window)) current.push(...reading(null, data.context_window))
  const models = mergeModels(previous?.spend.models ?? [], current)
  const modelNames = [...new Set([
    ...(previous?.paneUsage?.modelNames ?? models.flatMap(row => row.model === null ? [] : [row.model])),
    ...entries.map(([name]) => name),
  ])]
  const reported = data === null ? null : sessionCost(data)
  const known = previous?.paneUsage?.harnessDollars ?? null
  const harnessDollars = reported === null ? known : maximum(known ?? undefined, dollars(reported.dollars))
  const totalFromModels = modelTotal(models, modelNames)
  const legacyDollars = harnessDollars === null && totalFromModels === null ? legacyTotal(previous) : undefined
  const paneUsage = { harnessDollars, modelNames, ...(legacyDollars === undefined ? {} : { legacyDollars }) }
  const total = harnessDollars ?? totalFromModels ?? legacyDollars ?? null
  if (total !== null) return { spend: { kind: 'measured', from: 'pane', dollars: total, at, models }, paneUsage }
  const why = data === null ? 'No session status available' : 'No valid session dollar total'
  return { spend: { ...(runnerSpend(runner, at) ?? { kind: 'unmeasured', why }), models }, paneUsage }
}

// Pre-upgrade totals lack provenance. Keep them until a new total can be established.
function legacyTotal(previous?: Reading) {
  if (previous?.paneUsage !== undefined) return previous.paneUsage.legacyDollars
  return previous?.spend.kind === 'measured' ? previous.spend.dollars : undefined
}

function modelTotal(models: readonly ModelReading[], names: readonly string[]) {
  const costs = new Map(models.map(row => [row.model, row.dollars]))
  if (names.length === 0) return null
  let sum = 0
  for (const name of names) {
    const cost = costs.get(name)
    if (cost === undefined) return null
    sum += cost
  }
  return valid(sum) ? dollars(sum) : null
}

function maximum<T extends number>(known: T | undefined, next: T): T {
  return known !== undefined && known > next ? known : next
}

function mergeModels(known: readonly ModelReading[], next: readonly ModelReading[]): ModelReading[] {
  const models = new Map(known.map(row => [row.model, row]))
  for (const row of next) {
    const previous = models.get(row.model)
    models.set(row.model, {
      ...previous,
      model: row.model,
      ...(row.inputTokens === undefined ? {} : { inputTokens: maximum(previous?.inputTokens, row.inputTokens) }),
      ...(row.outputTokens === undefined ? {} : { outputTokens: maximum(previous?.outputTokens, row.outputTokens) }),
      ...(row.cacheReadTokens === undefined ? {} : { cacheReadTokens: maximum(previous?.cacheReadTokens, row.cacheReadTokens) }),
      ...(row.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: maximum(previous?.cacheWriteTokens, row.cacheWriteTokens) }),
      ...(row.dollars === undefined ? {} : { dollars: maximum(previous?.dollars, row.dollars) }),
    })
  }
  return [...models.values()]
}

type Start = {
  id: EventId
  pane: PaneId
  index: number
  reading?: Reading & { session: string }
}

async function loadHistory(log: EventLog) {
  const starts = new Map<TaskId, Start>()
  const panes = new Map<PaneId, EventId>()
  const sessions = new Map<string, EventId>()
  const recorded = new Set<TaskId>()
  const legacyPanes = new Set<PaneId>()
  for (const event of await log.events()) {
    if (event.kind === 'task.started' || event.kind === 'task.adopted') {
      starts.set(event.task, { id: event.id, pane: event.pane, index: event.kind === 'task.started' ? event.chainIndex ?? 0 : 0 })
      panes.set(event.pane, event.id)
    }
    if (event.kind === 'cost.measured') {
      recorded.add(event.task)
      const start = starts.get(event.task)
      if (start === undefined) continue
      if (event.session !== undefined) {
        start.reading = { session: event.session, spend: event.spend, paneUsage: event.paneUsage }
        sessions.set(event.session, start.id)
      } else if (event.spend.kind === 'measured' || (event.spend.models?.length ?? 0) > 0) {
        // A legacy figure cannot identify which session left the drop.
        legacyPanes.add(start.pane)
      }
    }
  }
  return { starts, panes, sessions, recorded, legacyPanes }
}

/** Attribute each session to one start or adoption, including across daemon restarts. */
export function taskSpendFor(log: EventLog, read: (pane: PaneId) => Promise<string | null>) {
  const drops = new Map<PaneId, Promise<string | null>>()
  function readDrop(pane: PaneId) {
    const drop = drops.get(pane) ?? read(pane)
    drops.set(pane, drop)
    return drop
  }

  let history: ReturnType<typeof loadHistory> | undefined
  const currentHistory = () => history ??= loadHistory(log)

  let appended = 0
  async function sample(task: TaskId, pane: PaneId, runner: string, now: Instant): Promise<Spend | undefined> {
    const { starts, panes, sessions, recorded, legacyPanes } = await currentHistory()
    const start = starts.get(task)
    if (start?.pane !== pane || panes.get(pane) !== start.id) return undefined
    const payload = await readDrop(pane)
    const data = payload === null ? null : statusPayload(payload)
    const session = data?.session_id
    const previous = start.reading
    if (typeof session !== 'string' || session.trim() === '') return previous?.spend
    if (previous !== undefined && previous.session !== session) return previous.spend
    if (previous === undefined && legacyPanes.has(pane)) return undefined
    const owner = sessions.get(session)
    if (owner !== undefined && owner !== start.id) return undefined

    const next = fromStatus(data, runner, now, previous)
    const { spend, paneUsage } = next
    if (previous !== undefined && isDeepStrictEqual(previous.paneUsage, paneUsage)
      && isDeepStrictEqual({ ...previous.spend, at: undefined }, { ...spend, at: undefined })) {
      return previous.spend
    }
    await log.append({ kind: 'cost.measured', task, at: now, spend, session, paneUsage })
    appended++
    start.reading = { session, ...next }
    sessions.set(session, start.id)
    recorded.add(task)
    return spend
  }

  async function liveDollars(task: TaskId, pane: PaneId, runner: string, now: Instant) {
    const spend = await sample(task, pane, runner, now)
    return spend?.kind === 'measured' ? spend.dollars : null
  }

  /** A sentinel can remove the running row before the meter sees its pane, even on the first tick. */
  async function measure(state: RunState, now: Instant): Promise<number> {
    const before = appended
    const finished = queueView(state).filter(row => row.kind === 'resolved')
    if (finished.length === 0) return 0
    // Observation may append a start or adoption after the first live read.
    history = undefined
    const { starts, recorded } = await currentHistory()
    for (const { task } of finished) {
      const start = starts.get(task.id)
      const runner = chosenAgentAt(task, state, start?.index ?? 0).kind ?? state.taskKind ?? 'claude'
      const spend = start === undefined ? undefined : await sample(task.id, start.pane, runner, now)
      if (spend !== undefined || recorded.has(task.id) || state.spend.some(row => row.task === task.id)) continue
      await log.append({ kind: 'cost.measured', task: task.id, at: now, spend: taskReading(null, runner, now) })
      appended++
      recorded.add(task.id)
    }
    return appended - before
  }
  return { readDrop, liveDollars, measure, startTick: () => { drops.clear(); history = undefined } }
}
