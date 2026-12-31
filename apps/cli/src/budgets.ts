import { POOL_READING_MAX_AGE, duration, instant, poolHeadroom, projectBudget, readingForPool, span } from '@positronic/deciding'
import type { Instant, IntegrationLaneBudget, LaneBudgetReading, PoolBudgetReading, PoolHeldBy, PoolsConfig } from '@positronic/deciding'
import { poolUsageText } from './pool-usage-view.js'
import type { PoolView } from './pool-usage-view.js'
import type { InstallConfig } from './install-config.js'
import { spendNote } from './lane-spend.js'
import type { LaneSpend } from './lane-spend.js'

const money = (amount: number, unit: string): string =>
  unit === 'USD' ? `$${amount.toFixed(2)}` : `${amount.toLocaleString('en-US')} ${unit}`

/**
 * The run's pool table and its latest pool readings, keyed by pool name. A lane
 * reads the pool of its own name. Absent, the command has no current state and
 * says so rather than implying a pool is open.
 */
export type PoolSnapshot = {
  readonly pools: PoolsConfig
  readonly readings: Readonly<Record<string, PoolBudgetReading>>
}

const UNITS = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000], ['second', 1_000]] as const
const utc = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/** Where `now` stands in the active period, counted in the largest unit the period holds twice, and when it resets. */
function timeline(cycle: { readonly startsAt: number; readonly endsAt: number }, now: number): string {
  if (now >= cycle.endsAt) return `period ended ${utc(cycle.endsAt)}`
  if (now < cycle.startsAt) return `period starts ${utc(cycle.startsAt)}`
  const length = cycle.endsAt - cycle.startsAt
  const [unit, ms] = UNITS.find(([, ms]) => length >= 2 * ms) ?? (['second', 1_000] as const)
  const total = Math.floor(length / ms)
  return `${Math.floor((now - cycle.startsAt) / ms)} of ${total} ${unit}${total === 1 ? '' : 's'}, resets ${utc(cycle.endsAt)}`
}

const HELD_BY: Readonly<Record<PoolHeldBy, string>> = { 'five-hour': 'five-hour window', week: 'week', 'day-share': "day's share", override: 'override line' }

function benchHold(pool: string, pools: PoolsConfig | undefined): string | null {
  const seen = new Set<string>()
  for (let name: string | undefined = pool; name !== undefined && !seen.has(name); name = pools?.[name]?.parent) {
    if (pools?.[name]?.benched === true) return `pool held: ${name === pool ? 'benched' : `${name} benched`}`
    seen.add(name)
  }
  return null
}

/** Whether the lane's pool can take work now: a separate question from whether the period lasts. */
function poolState(lane: string, snapshot: PoolSnapshot | undefined, now: Instant): string {
  if (snapshot === undefined) return 'pool not read'
  const pool = snapshot.pools[lane]
  if (pool === undefined) return 'pool not configured'
  const bench = benchHold(lane, snapshot.pools)
  if (bench !== null) return bench
  const reading = readingForPool(lane, snapshot.readings, snapshot.pools, now)
  const last = snapshot.readings[lane]
  if (reading === null && last?.shape === 'window' && last.readAt !== undefined && now - last.readAt > POOL_READING_MAX_AGE) {
    return `pool unknown: reading ${span(now - last.readAt)} old`
  }
  const headroom = poolHeadroom(pool.budget, reading)
  switch (headroom.kind) {
    case 'room': return `pool open: ${headroom.percent}% of ${headroom.ceilingPct}%`
    case 'unlimited': return 'pool open: seat'
    case 'unknown': return `pool unknown: ${headroom.why}`
    case 'over': {
      const held = reading?.shape === 'window' && reading.held !== undefined ? HELD_BY[reading.held] : 'ceiling'
      return `pool held: ${held} at ${headroom.percent}% of ${headroom.ceilingPct}%`
    }
    case 'overdrawn': return `pool held: overdrawn by ${headroom.by} points`
  }
}

/**
 * Render configured integration lane budgets as one answer per lane. `spend`
 * is what this instance recorded per lane; another instance on the same
 * account keeps its own record.
 */
export function renderBudgets(config: InstallConfig, now: number = Date.now(), pools?: PoolSnapshot, spend?: ReadonlyMap<string, readonly LaneSpend[] | string>, views?: readonly PoolView[]): string {
  const lanes = config.integrations ?? []
  const usage = (views ?? []).filter(pool => {
    const budget = config.pools?.[pool.id]?.budget
    return pool.shape === 'window' || (pool.shape === 'metered' && budget?.shape === 'metered' && budget.reader !== undefined)
  })
  const figures = usage.map(pool => `pool ${pool.id} — ${poolUsageText(pool)}\n`).join('')
  if (lanes.length === 0) return figures || 'No integration lanes are configured.\n'

  return `${lanes.map((lane) => {
    const budget = lane.budget
    const note = usage.some(pool => pool.id === lane.name)
      ? benchHold(lane.name, config.pools) : poolState(lane.name, pools, instant(now))
    const pool = note === null ? '' : `  ${note}`
    const recorded = spendNote(config.name, spend?.get(lane.name))
    if (budget === undefined) return `${lane.name}  budget not configured  maybe${pool}${recorded}`
    const projection = projectBudget(
      {
        lane: lane.name,
        amount: budget.amount,
        unit: budget.unit,
        billingKind: budget.billingKind,
        period: { startsAt: instant(budget.period.startsAt), endsAt: instant(budget.period.endsAt) },
        resetRule: {
          previousResetAt: instant(budget.resetRule.previousResetAt),
          nextResetAt: instant(budget.resetRule.nextResetAt),
        },
        maxReadingAge: duration(budget.maxReadingAgeMs),
      } satisfies IntegrationLaneBudget,
      budget.readings.map((reading) => ({ ...reading, at: instant(reading.at) })) satisfies readonly LaneBudgetReading[],
      instant(now),
    )
    const estimate = projection.reading?.source === 'estimated' ? ' (estimate)' : ''
    const spent = projection.spentPct === null ? 'unknown' : `${money((projection.spentPct * budget.amount) / 100, budget.unit)}${estimate}`
    const reason = projection.answer === 'maybe' ? `  — ${projection.why}` : ''
    return `${lane.name}  ${spent} of ${money(budget.amount, budget.unit)}  ${timeline(projection.cycle, now)}  ${projection.answer}${estimate}${pool}${reason}${recorded}`
  }).join('\n')}\n${figures}`
}
