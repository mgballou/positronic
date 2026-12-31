import { z } from 'zod'
import { TASK_AGENT_KINDS } from './config.js'
import { activePoolLimitHold, poolLimitHolds } from './decide.js'
import { EMPTY_RUN_STATE, PHASES, replayReadableLines, type Event, type RunSeed } from './event.js'
import { projectBudget, type IntegrationLaneBudget, type LaneBudgetReading } from './lane-budget.js'
import { POOL_READING_MAX_AGE, readerKindForPool } from './pool-budget.js'
import { duration, instant } from './primitives.js'
import { ReadModelV3 } from './read-model-schema.js'
import { isCurrent, parseClockFace, resolveFace, WINDOW_LENGTH } from './window.js'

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

/**
 * Event kinds that fill a long run's log and change nothing this status shows, so a reader may
 * drop their lines before `statusLog` parses them.
 */
export const STATUS_IGNORED_KINDS = ['run.no_room', 'progress.seen', 'runner.waited'] as const

/** The event kinds that carry a pool's readings: all a run no daemon holds still answers for. */
export const STATUS_READING_KINDS = ['pool.budget_read', 'window.read', 'week.read', 'week.reissued', 'codex.account_read'] as const

/** An instant a date can be made from: up to the end of the year 9999. */
const when = z.int().min(0).max(253_402_300_799_999)
const text = z.string()
const week = z.object({ at: when, percent: z.number(), from: text, resetAt: when.nullish() })

/**
 * What the events this status shows must hold. `reduce` trusts a payload, so one of the wrong shape
 * would reach the snapshot and fail it whole. Fields the status does not show are not checked.
 */
const PAYLOADS: Partial<Record<Event['kind'], z.ZodType>> = {
  'pool.budget_read': z.object({ at: when, pool: text, reading: z.discriminatedUnion('shape', [
    z.object({ shape: z.literal('window'), percent: z.number().nullable(), paceGap: z.number().nullish(), held: text.nullish(), window: text.optional(), resetsAt: when.nullish(),
      reportedPercent: z.number().optional(), limitPct: z.number().optional(), lastReadAt: when.optional() }),
    z.object({ shape: z.literal('seat') }),
    z.object({ shape: z.literal('metered'), leftUsd: z.number().nullish(), lastReadAt: when.optional() }),
  ]) }),
  'window.read': z.object({ at: when, readings: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('reading'), source: text, percent: z.number(), weekPercent: z.number().nullish(), readAt: when,
      resetAt: when.nullish(), resetFace: text, paneState: z.enum(['working', 'idle', 'done']) }),
    z.object({ kind: z.literal('absent'), source: text }),
  ])) }),
  'week.read': week,
  'week.reissued': week,
  'codex.account_read': z.object({ at: when,
    account: z.object({ readAt: when, planType: text.nullable(),
      windows: z.array(z.object({ minutes: z.number().nullable(), percent: z.number(), resetsAt: when.nullable() })),
      resetCredits: z.object({ availableCount: z.number(), expiresAt: when.nullable() }).nullable() }),
    replaceLimits: z.object({ pools: z.array(text), until: when }).optional() }),
  'task.limited': z.object({ at: when, task: text, resets: when, until: when, pool: text.optional(), guessed: z.literal(true).optional() }),
  'task.limit_requeued': z.object({ at: when, task: text }),
  'task.limit_lifted': z.object({ at: when, task: text, pool: text }),
  'block.held': z.object({ at: when, task: text, resets: when, until: when }),
  // A claim written before titles existed takes its lane's name.
  'run.claimed': z.object({ at: when, runId: text, lane: text }),
  'phase.entered': z.object({ phase: z.enum(PHASES) }),
  'decision.opened': z.object({ decision: z.object({ id: z.number() }) }),
}
const readable = (event: Event) => PAYLOADS[event.kind]?.safeParse(event).success ?? true

/**
 * Keep only the evidence needed between polls. An end clears claimedAt, even in an idle phase.
 * A line that cannot be read is skipped and counted in `damaged`, so one bad line in one log
 * does not take the whole status down.
 */
export function statusLog(lines: readonly string[], seed: RunSeed, modified: number) {
  const { state, damaged } = replayReadableLines(lines, EMPTY_RUN_STATE(seed), readable)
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
      // replayReadableLines tolerates a torn final write.
    }
  }
  const run = state.runId === null || state.claimedAt === null ? null : {
    id: state.runId, lane: state.lane, title: state.title || null, phase: state.phase,
    updatedAt, rows: state.queue.length, openDecisions: state.openDecisions.length,
  }
  const limits = new Map<string, ReturnType<typeof poolLimitHolds>>()
  if (state.limited?.length) {
    const ids = new Set([...Object.keys(seed.pools ?? {}), ...Object.keys(state.poolReadings ?? {}),
      ...state.limited.flatMap(hold => hold.pool === undefined ? [] : [hold.pool])])
    for (const id of ids) {
      const holds = poolLimitHolds(id, state)
      if (holds.length) limits.set(id, holds)
    }
  }
  return { run, damaged, codexAccount: state.codexAccount, readings: state.poolReadings, panes: state.readings, reset: state.windowReset, week: state.week, limits }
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

type WindowEvidence = Pick<Pool, 'percent' | 'readAt' | 'resetAt' | 'freshness' | 'held' | 'paceGap'>

/**
 * Which reading a pool shows. A live run's fresh reading comes first, and an ended run only fills
 * in when no live run has one: its own fresh reading, or else the last reading any run took, which
 * is stale. Fresh readings of the two are never compared by time, because an idle pane's `readAt`
 * says when the daemon looked, not when the figure was current. Within either group a working pane
 * comes before an idle one, and a pane before a recorded pool reading unless that reading is
 * higher. One thing goes before all of this: a window only fills until it resets, so an idle pane
 * below a figure that a working pane or a pool reading showed in the same window repeats an older
 * one. It is left out, whichever run it is in.
 */
function windowEvidence(id: string, logs: readonly Log[], settings: Settings, now: number, claude: boolean, validSince: number, configured: boolean) {
  const freshness = (readAt: number | null, resetAt: number | null): Pool['freshness'] => {
    if (readAt === null) return null
    return readAt < validSince || now - readAt > POOL_READING_MAX_AGE || (resetAt !== null && resetAt <= now)
      ? 'stale' : 'fresh'
  }
  const recorded = logs.flatMap(log => {
    const reading = log.readings?.[id]
    if (reading?.shape !== 'window') return []
    const readAt = reading.readAt ?? null
    const resetAt = reading.resetsAt !== undefined ? reading.resetsAt : claude && reading.held === 'week' ? log.week?.resetAt ?? null
      : claude && reading.held === 'five-hour' ? log.reset ?? null : null
    return [{ percent: reading.reportedPercent ?? reading.percent, readAt, resetAt, freshness: freshness(readAt, resetAt),
      held: reading.held ?? null, window: reading.window, limitPct: reading.limitPct, lastReadAt: reading.lastReadAt,
      paceGap: reading.paceGap ?? null, open: log.run !== null }]
  })
  if (configured) {
    const newest = recorded.sort((a, b) => (b.readAt ?? 0) - (a.readAt ?? 0))
    const latest = newest[0]
    if (latest?.percent !== null) return latest
    const lastGood = newest.find(item => item.percent !== null)?.readAt ?? undefined
    return { ...latest, lastReadAt: latest.lastReadAt ?? lastGood }
  }
  const zone = settings.seed.zone
  const seen = claude ? logs.flatMap(log => log.panes.flatMap(pane => {
    if (pane.kind !== 'reading') return []
    const readAt = pane.readAt
    const resetAt = pane.resetAt ?? (parseClockFace(pane.resetFace) === null ? null : resolveFace(pane.resetFace, readAt, zone))
    const current = pane.resetAt != null || isCurrent(pane, instant(now), zone)
    return [{ percent: pane.percent, readAt, resetAt, freshness: current ? freshness(readAt, resetAt) : 'stale',
      held: null, paceGap: null, window: undefined, lastReadAt: undefined, limitPct: undefined, open: log.run !== null, working: pane.paneState === 'working' }] as const
  })) : []
  // A weekly figure says nothing about the five-hour window a pane reads.
  const measured = [...seen.filter(pane => pane.working), ...recorded.filter(({ held }) => held === 'five-hour')]
    .filter(({ readAt }) => (readAt ?? 0) >= validSince)
  const panes = seen.filter(({ working, percent, resetAt }) => working || resetAt === null || !measured.some(other =>
    (other.percent ?? -1) > percent && other.readAt !== null && other.readAt < resetAt && other.readAt >= resetAt - WINDOW_LENGTH))

  const newest = (a: WindowEvidence, b: WindowEvidence) =>
    (b.readAt ?? 0) - (a.readAt ?? 0) || (b.percent ?? -1) - (a.percent ?? -1) ||
    (b.resetAt ?? 0) - (a.resetAt ?? 0)
  for (const open of [true, false]) {
    const current = (item: WindowEvidence & { open: boolean }) => item.freshness === 'fresh' && item.open === open
    const pane = panes.filter(current).sort((a, b) =>
      Number(b.working) - Number(a.working) || b.percent - a.percent || newest(a, b))[0]
    const meter = recorded.filter(current).sort(newest)[0]
    if (pane && (meter?.percent == null || pane.percent >= meter.percent)) return pane
    if (meter) return meter
  }
  return [...recorded, ...panes].sort(newest)[0]
}

function readerCredit(id: string, logs: readonly Log[], now: number) {
  const latest = logs.flatMap(log => {
    const reading = log.readings?.[id]
    return reading?.shape === 'metered' && reading.readAt !== undefined ? [{ ...reading, readAt: reading.readAt }] : []
  }).sort((a, b) => b.readAt - a.readAt)[0]
  const readAt = latest?.lastReadAt ?? (latest?.leftUsd != null ? latest.readAt : null)
  const freshness = readAt === null ? null : latest?.lastReadAt !== undefined || now - readAt > POOL_READING_MAX_AGE ? 'stale' : 'fresh'
  return { leftUsd: freshness === 'fresh' ? latest?.leftUsd ?? null : null, readAt, freshness } as const
}

function poolView(id: string, logs: readonly Log[], settings: Settings, now: number): Pool {
  const { pools, taskAgents } = settings.seed
  const config = pools?.[id]?.budget
  const window = config?.shape === 'window' ? config : undefined
  const budget = settings.integrations.find(lane => lane.name === id)?.budget
  const usage = budget && consumption(id, budget, now)
  const claude = window !== undefined && !window.reader && readerKindForPool(id, taskAgents, TASK_AGENT_KINDS, pools) === 'claude'
  const holds = logs.filter(log => log.run !== null).flatMap(log => log.limits.get(id) ?? [])
  const hold = activePoolLimitHold(holds, now)
  // A reading from the closed window cannot outrank one taken after the hold.
  const validSince = holds.reduce((latest, hold) =>
    Math.max(latest, hold.until <= now ? hold.until : hold.since ?? hold.until), -Infinity)
  const reading = windowEvidence(id, logs, settings, now, claude, validSince, window?.reader !== undefined)
  const credit = config?.shape === 'metered' && config.reader !== undefined ? readerCredit(id, logs, now) : undefined
  const held = hold ? hold.guessed ? 'usage-limit-retry' : 'usage-limit' : reading?.held ?? null
  const windowReading = {
    percent: reading?.percent ?? null, readAt: reading?.lastReadAt ?? (reading?.percent != null ? reading.readAt : null),
    resetAt: hold ? hold.resetAt ?? null : reading?.resetAt ?? null,
    freshness: reading?.lastReadAt !== undefined ? 'stale' as const : reading?.freshness ?? null,
  }
  // Keep the billing clock even when the same pool also reports a window.
  return {
    id, shape: config?.shape ?? (reading ? 'window' : null), ceilingPct: reading?.limitPct ?? window?.ceilingPct ?? null,
    held, ...(reading?.window === undefined ? {} : { window: reading.window }), paceGap: reading?.paceGap ?? null,
    amount: usage?.amount ?? null, whole: usage?.whole ?? null, remaining: credit === undefined ? usage?.remaining ?? null : credit.leftUsd,
    unit: usage?.unit ?? null, source: usage?.source ?? null, projectedPct: usage?.projectedPct ?? null,
    amountReadAt: credit === undefined ? usage?.readAt ?? null : credit.readAt, amountResetAt: usage?.resetAt ?? null, amountFreshness: credit === undefined ? usage?.freshness ?? null : credit.freshness,
    ...(reading || hold || !usage ? windowReading : usage),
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

/**
 * `logs` holds one entry per run read. Its `run` is null unless a live daemon holds that run: a
 * crashed run's log looks open, but only its readings count, and `unended` names it.
 */
export function instanceStatus(settings: Settings, logs: readonly Log[], handoffs: InstanceStatus['handoffs'],
  effectivePoolCaps: InstanceStatus['effectivePoolCaps'], now: number, chatPane?: string,
  unended: InstanceStatus['unended'] = []): InstanceStatus {
  const { seed, integrations, lanes, harnesses } = settings
  const runs = logs.flatMap(({ run }) => {
    if (!run) return []
    const harness = integrations.find(lane => lane.name === run.lane)?.harness ?? (harnesses.length === 1 ? harnesses[0] : null)
    return [{ ...run, harness: harness ?? null }]
  }).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  const ids = new Set([...Object.keys(seed.pools ?? {}), ...logs.flatMap(log => [...Object.keys(log.readings ?? {}), ...log.limits.keys()]),
    ...integrations.filter(lane => lane.budget).map(lane => lane.name)])
  const pools = [...ids].sort().map(id => poolView(id, logs, settings, now))
  const lane = runs[0]?.lane
  const preferred = lanes.find(item => item.name === lane)?.pool ?? lane ?? undefined
  const chat = logs.filter(log => log.run !== null).flatMap(log => log.panes.flatMap(p =>
    p.kind === 'reading' && p.source === chatPane && p.paneState === 'working' ? [p] : []))
    .sort((a, b) => b.readAt - a.readAt)[0]
  const unrecorded: string[] = []
  for (const [section, rows] of Object.entries({ runs, pools, handoffs })) {
    rows.forEach((row, i) => {
      for (const [key, value] of Object.entries(row)) if (value === null) unrecorded.push(`/${section}/${i}/${key}`)
    })
  }
  // A run whose log lost lines shows what the rest of it says, and names what that may get wrong.
  const damaged = new Set(logs.flatMap(log => log.run && log.damaged > 0 ? [log.run.id] : []))
  runs.forEach(({ id }, i) => {
    if (damaged.has(id)) unrecorded.push(...['phase', 'rows', 'openDecisions'].map(key => `/runs/${i}/${key}`))
  })
  return ReadModelV3.parse({
    version: 3, stale: false, runs, unended, pools, handoffs, effectivePoolCaps, unrecorded,
    chat: chat ? { percent: chat.percent, weekPercent: chat.weekPercent ?? null } : null,
    handoffSummary: { activeCount: handoffs.filter(h => h.state !== 'done' && h.state !== 'stopped').length },
    displayRunId: runs[0]?.id ?? null, displayRunReason: runs.length ? 'most recently updated live run' : null,
    ...displayPool(pools, preferred),
  })
}
