import type { Instant, PoolReaderConfig, PoolWindowRead } from '../../../packages/deciding/src/index.js'
import { mins, poolWindowOf } from '../../../packages/deciding/src/index.js'

export const POOL_READER_INTERVAL = mins(5)

export type RunCommand = (argv: readonly string[]) => Promise<string | null>

/** Cache provider reads and failures alike so one unavailable provider is not polled every tick. */
export function poolWindowReader(
  run: RunCommand,
  now: () => Instant,
  interval = POOL_READER_INTERVAL,
): (pool: string, reader: PoolReaderConfig) => Promise<PoolWindowRead | null> {
  const kept = new Map<string, { readonly at: Instant; readonly read: PoolWindowRead | null }>()
  return async (pool, reader) => {
    const key = JSON.stringify([pool, reader.command])
    const at = now()
    const previous = kept.get(key)
    if (previous !== undefined && at - previous.at < interval) return previous.read

    let result: PoolWindowRead | null = null
    try {
      const stdout = await run(reader.command)
      if (stdout !== null) result = poolWindowOf(JSON.parse(stdout) as unknown)
    } catch {
      result = null
    }
    kept.set(key, { at, read: result })
    return result
  }
}
