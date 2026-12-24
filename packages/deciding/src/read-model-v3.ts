import type { z } from 'zod'
import { TASK_AGENT_KINDS } from './config.js'
import { EMPTY_RUN_STATE, queueView, replayLines, type RunSeed } from './event.js'
import { projectBudget, type IntegrationLaneBudget, type LaneBudgetReading } from './lane-budget.js'
import { POOL_READING_MAX_AGE, readerKindForPool } from './pool-budget.js'
import { duration, instant } from './primitives.js'
import { ReadModelV3 } from './read-model-schema.js'

export type InstanceStatus = z.infer<typeof ReadModelV3>
type Pool = InstanceStatus['pools'][number]
type Budget = {
  amount: number
  unit: string
  billingKind: IntegrationLaneBudget['billingKind']
  period: { startsAt: number; endsAt: number }
  resetRule: { previousResetAt: number; nextResetAt: number }
  maxReadingAgeMs: number
  readings: readonly (Omit<LaneBudgetReading, 'at'> & { at: number })[]
}
type Settings = {
  seed: RunSeed
  lanes: readonly { name: string; pool?: string | undefined }[]
  integrations: readonly { name: string; harness: string; budget?: Budget | undefined }[]
  harnesses: readonly string[]
}

/** Keep only the evidence needed between polls. An end clears claimedAt, even in an idle phase. */
export function statusLog(lines: readonly string[], seed: RunSeed, modified: number) {
  const state = replayLines(lines, EMPTY_RUN_STATE(seed))
  // A copy or a tie in file mtimes must not change the display run.
  let updatedAt = modified
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim()
    if (!line) continue
    try {
      const event = JSON.parse(line) as { at?: unknown }
      if (typeof event.at === 'number') updatedAt = event.at
      break
    } catch {
      // replayLines tolerates a torn final write.
    }
  }
  const run = state.runId === null || state.claimedAt === null ? null : {
    id: state.runId, lane: state.lane, title: state.title || null, phase: state.phase,
    updatedAt, rows: queueView(state).length, openDecisions: state.openDecisions.length,
  }
  return { run, readings: state.poolReadings, panes: state.readings, reset: state.windowReset, week: state.week }
}
type Log = ReturnType<typeof statusLog>

function consumption(id: string, budget: Budget, now: number) {
  const { reading, cycle, projectedPct } = projectBudget({
    lane: id, amount: budget.amount, unit: budget.unit, billingKind: budget.billingKind,
    period: { startsAt: instant(budget.period.startsAt), endsAt: instant(budget.period.endsAt) },
    resetRule: { previousResetAt: instant(budget.resetRule.previousResetAt), nextResetAt: instant(budget.resetRule.nextResetAt) },
    maxReadingAge: duration(budget.maxReadingAgeMs),
  }, budget.readings.map(r => ({ ...r, at: instant(r.at) })), instant(now))
  return {
    amount: reading?.amount ?? null, whole: budget.amount, unit: budget.unit, projectedPct,
    remaining: reading === null ? null : budget.amount - reading.amount,
    source: reading?.source ?? null, resetAt: cycle.endsAt, readAt: reading?.at ?? null,
    percent: reading === null || budget.amount <= 0 ? null : reading.amount / budget.amount * 100,
    freshness: reading === null ? null : now >= cycle.endsAt || now - reading.at > budget.maxReadingAgeMs ? 'stale' : 'fresh',
  } as const
}

function poolView(id: string, logs: readonly Log[], settings: Settings, now: number): Pool {
  const { pools, taskAgents } = settings.seed
  const config = pools?.[id]?.budget
  const window = config?.shape === 'window' ? config : undefined
  const budget = settings.integrations.find(lane => lane.name === id)?.budget
  const usage = budget && consumption(id, budget, now)
  const claude = window && !window.reader && readerKindForPool(id, taskAgents, TASK_AGENT_KINDS, pools) === 'claude'
  const latest = logs.flatMap(log => {
    const reading = log.readings?.[id]
    return reading?.shape === 'window' ? [{ log, reading }] : []
  }).sort((a, b) => (b.reading.readAt ?? 0) - (a.reading.readAt ?? 0))[0]
  const reading = latest?.reading
  const pane = claude ? logs.flatMap(log => log.panes.flatMap(p =>
    p.kind === 'reading' && p.paneState === 'working' ? [{ ...p, reset: p.resetAt ?? log.reset }] : []))
    .sort((a, b) => b.readAt - a.readAt)[0] : undefined
  const reset = !claude ? null : reading?.held === 'week' ? latest?.log.week?.resetAt
    : reading?.held === 'day-share' || reading?.held === 'override' ? null : pane?.reset ?? latest?.log.reset
  const readAt = reading ? reading.readAt ?? null : pane?.readAt ?? null
  const stale = readAt !== null && (now - readAt > POOL_READING_MAX_AGE || (reset != null && reset <= now))
  const windowReading: Pick<Pool, 'percent' | 'readAt' | 'resetAt' | 'freshness'> = {
    percent: reading ? reading.percent : pane?.percent ?? null, readAt, resetAt: reset ?? null,
    freshness: readAt === null ? null : stale ? 'stale' : 'fresh',
  }
  // Keep the billing clock even when the same pool also reports a window.
  return {
    id, shape: config?.shape ?? reading?.shape ?? null, ceilingPct: window?.ceilingPct ?? null,
    held: reading?.held ?? null, paceGap: reading?.paceGap ?? null,
    amount: usage?.amount ?? null, whole: usage?.whole ?? null, remaining: usage?.remaining ?? null,
    unit: usage?.unit ?? null, source: usage?.source ?? null, projectedPct: usage?.projectedPct ?? null,
    amountReadAt: usage?.readAt ?? null, amountResetAt: usage?.resetAt ?? null, amountFreshness: usage?.freshness ?? null,
    ...(reading || pane || !usage ? windowReading : usage),
  }
}

function displayPool(pools: Pool[], preferred: string | undefined) {
  const chosen = pools.find(pool => pool.id === preferred && pool.freshness === 'fresh')
    ?? pools.find(pool => pool.freshness === 'fresh')
    ?? pools.find(pool => pool.id === preferred)
    ?? pools.find(pool => pool.readAt !== null) ?? pools[0]
  return {
    displayBudgetPoolId: chosen?.id ?? null,
    displayBudgetPoolReason: !chosen ? null : chosen.id === preferred ? 'display run lane'
      : chosen.freshness === 'fresh' ? 'first fresh pool' : chosen.readAt !== null ? 'first recorded pool' : 'first configured pool',
  }
}

export function instanceStatus(settings: Settings, logs: readonly Log[], handoffs: InstanceStatus['handoffs'],
  effectivePoolCaps: InstanceStatus['effectivePoolCaps'], now: number, chatPane?: string): InstanceStatus {
  const { seed, integrations, lanes, harnesses } = settings
  const runs = logs.flatMap(({ run }) => {
    if (!run) return []
    const harness = integrations.find(lane => lane.name === run.lane)?.harness ?? (harnesses.length === 1 ? harnesses[0] : null)
    return [{ ...run, harness: harness ?? null }]
  }).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  const ids = new Set([...Object.keys(seed.pools ?? {}), ...logs.flatMap(log => Object.keys(log.readings ?? {})),
    ...integrations.filter(lane => lane.budget).map(lane => lane.name)])
  const pools = [...ids].sort().map(id => poolView(id, logs, settings, now))
  const lane = runs[0]?.lane
  const preferred = lanes.find(item => item.name === lane)?.pool ?? lane ?? undefined
  const chat = logs.filter(log => log.run).flatMap(log => log.panes.flatMap(p =>
    p.kind === 'reading' && p.source === chatPane && p.paneState === 'working' ? [p] : []))
    .sort((a, b) => b.readAt - a.readAt)[0]
  const unrecorded: string[] = []
  for (const [section, rows] of Object.entries({ runs, pools, handoffs })) {
    rows.forEach((row, i) => {
      for (const [key, value] of Object.entries(row)) if (value === null) unrecorded.push(`/${section}/${i}/${key}`)
    })
  }
  return ReadModelV3.parse({
    version: 3, stale: false, runs, pools, handoffs, effectivePoolCaps, unrecorded,
    chat: chat ? { percent: chat.percent, weekPercent: chat.weekPercent ?? null } : null,
    handoffSummary: { activeCount: handoffs.filter(h => h.state !== 'done' && h.state !== 'stopped').length },
    displayRunId: runs[0]?.id ?? null, displayRunReason: runs.length ? 'most recently updated open log' : null,
    ...displayPool(pools, preferred),
  })
}
