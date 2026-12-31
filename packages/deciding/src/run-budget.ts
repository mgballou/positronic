import type { PoolsConfig } from './config.js'
import { CLAUDE_POOL, TASK_AGENT_KINDS } from './config.js'
import type { RunState } from './event.js'
import type { PoolBudgetReading } from './pool-budget.js'
import { overPoolBudget, poolOverdrawnBy, readerKindForPool, readingForPool } from './pool-budget.js'
import type { PoolHeldBy } from './pool-reader.js'
import type { Instant, Percent } from './primitives.js'
import { weekCapFor, weekResetAt } from './week.js'

export type Spent = {
  readonly why: 'pool-usage-limited' | 'pool-budget-reached' | 'pool-overdrawn' | 'week-cap-reached'
  readonly pool: string
  readonly overdrawnBy?: number
  readonly heldBy?: PoolHeldBy
}

/** An unread or reset week cannot be over the run's cap. */
export const overWeekCap = (state: RunState, now: Instant): boolean => {
  const standing = weekAgainstCap(state, now)
  return standing !== null && standing.read >= standing.cap
}

/** The weekly figure and the cap it is held to, or `null` for each reason `overWeekCap` gives. */
export function weekAgainstCap(
  state: RunState,
  now: Instant,
): { readonly read: Percent; readonly cap: Percent } | null {
  /**
   * *"If override is on, then things can continue to run forward as much as
   * time allows."* It suspends this cap and nothing else — the five-hour
   * ceiling, the deadline and the concurrency cap are different limits about
   * different things and are all still in force.
   *
   * **An override with a line moves the cap to it instead**. The
   * day's share is lifted and the week is held to the line he named, so a row
   * is admitted below it and refused at it. The reading rules below still
   * hold: an unread or reset week is not over anything.
   */
  const line = state.weekOverride ? state.weekOverridePct : undefined
  if (line === null) return null

  const read = state.week
  if (read === null) return null
  if (read.readAt < weekResetAt(now, state.weekPlan, state.zone)) return null

  const cap = line ?? weekCapFor(state, now)
  if (cap === null) return null

  return { read: read.percent, cap }
}

/** The Claude window applies to the pool and its descendants, regardless of runner. */
export function spendsTheClaudeWindow(pool: string, state: RunState): boolean {
  const above = state.pools === undefined ? [] : ancestorPools(pool, state.pools)
  return [pool, ...above].includes(CLAUDE_POOL)
}

/** Check the pool, its ancestors and the weekly cap for pools that spend the Claude window. */
export function spentAt(pool: string, state: RunState, now: Instant, routing = false): Spent | null {
  const pools = state.pools
  const readings = routing ? routingReadings(state) : state.poolReadings
  if (pools !== undefined) {
    const over = [pool, ...ancestorPools(pool, pools)].find((name) => {
      const budget = pools[name]?.budget
      return (
        budget !== undefined &&
        overPoolBudget(budget, readingForPool(name, readings, pools, now))
      )
    })
    if (over !== undefined) {
      /**
       * A pot spent past its whole is named as that, with how far past, so the
       * refusal says *overdrawn by 5 points* rather than *at the ceiling* for
       * an account at 105%. At exactly 100 it is a pool at its ceiling.
       */
      const reading = readingForPool(over, readings, pools, now)
      const by = poolOverdrawnBy(reading)
      // Preserve which window or pacing limit set the reading.
      const heldBy =
        reading !== null && reading.shape === 'window' && reading.held !== undefined
          ? { heldBy: reading.held }
          : {}
      return by > 0
        ? { why: 'pool-overdrawn', pool: over, overdrawnBy: by, ...heldBy }
        : { why: 'pool-budget-reached', pool: over, ...heldBy }
    }
  }
  if (spendsTheClaudeWindow(pool, state) && overWeekCap(state, now)) {
    return { why: 'week-cap-reached', pool }
  }
  return null
}

/** Custom non-Codex readers already gate starts in the daemon. Keep the runner-chain choice as it was. */
function routingReadings(state: RunState): Readonly<Record<string, PoolBudgetReading>> {
  const ending = state.endsWith === null || state.pools === undefined ? [] : [state.endsWith, ...ancestorPools(state.endsWith, state.pools)]
  return Object.fromEntries(Object.entries(state.poolReadings ?? {}).flatMap<readonly [string, PoolBudgetReading]>(([name, reading]) => {
    const budget = state.pools?.[name]?.budget
    if (reading.shape !== 'window' || reading.configuredReader !== true || budget?.shape !== 'window' || budget.reader === undefined) return [[name, reading] as const]
    const codex = readerKindForPool(name, state.taskAgents, TASK_AGENT_KINDS, state.pools) === 'codex'
    if (codex && reading.codexFallback !== undefined) return [[name, { shape: 'window', ...reading.codexFallback }] as const]
    return codex || ending.includes(name) ? [[name, reading] as const] : []
  }))
}

/**
 * **Whether the pool that ends this lane has reached its line.** The lane's
 * `endsWith` names it and `spentAt` answers for it, so the line is the one a
 * start on that pool would be refused at. Absent, the lane has no such pool and
 * nothing ends it, which is every night lane.
 *
 * A usage limit is not that line: it lifts at a known time, and a lane that
 * ended on one would leave its rows for nobody.
 *
 * Exported because `outcomeOf` asks it too: a run this closed has every row
 * left refused `lane-ended`, and without the question there it read `stuck`.
 */
export const laneEnded = (state: RunState, now: Instant): boolean => {
  if (state.endsWith === null) return false
  return state.endingBudgetReached || spentAt(state.endsWith, state, now) !== null
}

export const ancestorPools = (pool: string, pools: PoolsConfig): readonly string[] => {
  const ancestors: string[] = []
  const seen = new Set<string>()
  let parent = pools[pool]?.parent
  while (parent !== undefined && !seen.has(parent)) {
    ancestors.push(parent)
    seen.add(parent)
    parent = pools[parent]?.parent
  }
  return ancestors
}
