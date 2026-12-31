import type { InstanceStatus } from '@positronic/deciding'

export type PoolView = InstanceStatus['pools'][number]

const iso = (at: number): string => new Date(at).toISOString()
const figure = (percent: number): number => +percent.toFixed(1)

const noReading = (at: number | null): string => at === null ? 'no reading' : `no reading since ${iso(at)}`

/** Each command uses the same pool evidence, timestamp and limit. */
export function poolUsageText(pool: PoolView): string {
  const hold = pool.held === 'usage-limit-retry' ? '; held for a usage limit (reset unknown)'
    : pool.held === 'usage-limit' ? '; held for a usage limit' +
      (pool.resetAt === null ? '' : ` (reset ${iso(pool.resetAt)})`) : ''
  return usageText(hold ? { ...pool, resetAt: null } : pool) + hold
}

function usageText(pool: PoolView): string {
  if (pool.shape === 'metered') {
    if (pool.amountFreshness !== 'fresh' || pool.remaining === null || pool.amountReadAt === null) return noReading(pool.amountReadAt)
    const dollars = Number(pool.remaining.toFixed(2))
    return `${dollars < 0 ? '-' : ''}$${Math.abs(dollars).toFixed(2)} left; read ${iso(pool.amountReadAt)}`
  }
  if (pool.percent === null || pool.freshness === 'stale') return noReading(pool.freshness === 'stale' ? pool.readAt : null)
  const limit = pool.ceilingPct === null ? '' : ` of ${figure(pool.ceilingPct)}%`
  const age = pool.readAt === null ? '' : `; read ${iso(pool.readAt)}`
  const window = pool.window === undefined || pool.window === null ? '' : ` (${pool.window})`
  const reset = pool.resetAt === null ? '' : `, resets ${iso(pool.resetAt)}`
  return `${figure(pool.percent)}%${limit}${window}${age}${reset}`
}
