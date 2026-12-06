import { join } from 'node:path'
import { repository } from '@positronic/runtime'
import type { Reading } from '@positronic/records'

const MAX_AGE_MS = 15 * 60 * 1000

export type UsageResult = {
  readonly pools: readonly {
    readonly pool: string
    readonly status: 'fresh' | 'stale' | 'historical' | 'uncertain' | 'unknown'
    readonly used: number | null
    readonly left: number | null
    readonly unit: Reading['unit'] | null
    readonly ageMinutes: number | null
    readonly window: Reading['window'] | null
    readonly resetAt: Reading['resetAt'] | null
    readonly readAt: Reading['readAt'] | null
    readonly source: Reading['source'] | null
  }[]
}

export type UsageHandler = (
  stateFolder: string,
  pools: readonly string[],
  now?: Date,
  json?: boolean,
) => Promise<string>

export type UsageRegistry = {
  readonly add: (name: string, handler: UsageHandler) => void
}

/** Print one honest line for each configured pool using its latest stored reading. */
export async function usage(
  stateFolder: string,
  pools: readonly string[],
  now = new Date(),
  json = false,
): Promise<string> {
  const readings = repository('reading')
  const values = await Promise.all(pools.map(async pool => {
    const reading = await readings.read(join(stateFolder, 'readings', `${pool}.json`))
    return present(pool, reading, now)
  }))
  const result: UsageResult = { pools: values }
  if (json) return `${JSON.stringify(result, null, 2)}\n`
  return values.length === 0 ? 'No pool readings.\n' : `${values.map(format).join('\n')}\n`
}

/** Add the handler to the CLI's command registry; bin.ts can wire it in one line. */
export function register(registry: UsageRegistry): void {
  registry.add('usage', usage)
}

function present(pool: string, reading: Reading | null, now: Date): UsageResult['pools'][number] {
  if (reading === null || reading.unavailableReason !== null || (reading.used === null && reading.remaining === null)) {
    return {
      pool, status: 'unknown', used: null, left: null, unit: reading?.unit ?? null, ageMinutes: null,
      window: reading?.window ?? null, resetAt: reading?.resetAt ?? null,
      readAt: reading?.readAt ?? null, source: reading?.source ?? null,
    }
  }

  if (Date.parse(reading.readAt) > now.getTime()) {
    return {
      pool, status: 'uncertain', used: reading.used, left: reading.remaining, unit: reading.unit,
      ageMinutes: null, window: reading.window, resetAt: reading.resetAt,
      readAt: reading.readAt, source: reading.source,
    }
  }

  const ageMs = now.getTime() - Date.parse(reading.readAt)
  const ageMinutes = Math.floor(ageMs / 60_000)
  const historical = reading.resetAt !== null && Date.parse(reading.resetAt) <= now.getTime()
  return {
    pool,
    status: historical ? 'historical' : ageMs > MAX_AGE_MS ? 'stale' : 'fresh',
    used: reading.used,
    left: reading.remaining,
    unit: reading.unit,
    ageMinutes,
    window: reading.window,
    resetAt: reading.resetAt,
    readAt: reading.readAt,
    source: reading.source,
  }
}

function format(reading: UsageResult['pools'][number]): string {
  if (reading.status === 'unknown') return `${reading.pool}: unknown`
  const amounts: string[] = []
  if (reading.used !== null) amounts.push(reading.unit === 'percent' ? `${reading.used}% used` : `${reading.used} ${reading.unit} used`)
  if (reading.left !== null) amounts.push(reading.unit === 'percent' ? `${reading.left}% left` : `${reading.left} ${reading.unit} left`)
  if (reading.status === 'uncertain') {
    return `${reading.pool}: ${amounts.join(', ')} (timestamp uncertain: ${reading.readAt} is in the future)`
  }
  if (reading.status === 'historical') {
    return `${reading.pool}: ${amounts.join(', ')} (historical ${reading.window} window; reset ${reading.resetAt})`
  }
  const freshness = reading.status === 'stale' ? ` (stale, ${reading.ageMinutes}m old)` : ''
  return `${reading.pool}: ${amounts.join(', ')}${freshness} (${reading.window} window, resets ${reading.resetAt ?? 'unknown'})`
}
