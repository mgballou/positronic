import type { Instant, PoolBudgetReading, RunState } from '../../../packages/deciding/src/index.js'
import { mins, spentShare } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { MAX_READING_AGE_MS } from './admission.js'
import type { PoolAdmission } from './admission.js'

/** How long a logged figure that has not moved stands before a newer read of it is logged again. */
const REPEAT_AFTER = Number(mins(5))

/**
 * Log what the pool that ends this lane has spent, so the decision that follows can
 * see its line. The core reads a pool only through `pool.budget_read`, and admission
 * reads one only for a row about to start: with neither, a lane's `endsWith` closed
 * nothing. A lane that names no pool is never read here.
 *
 * An unread pool logs nothing: unknown is not spent. A figure too old to admit a row
 * is too old to end a lane. Returns whether the log changed, so the caller replays.
 *
 * A crossing from the log closes dispatch for the rest of the run. Once it is recorded,
 * further reads for the ending budget are unnecessary.
 */
export async function readLaneEnd(input: {
  readonly state: RunState
  readonly log: EventLog
  /** The ending pool and each pool above it, as admission reads them. */
  readonly read: (pool: string) => Promise<readonly PoolAdmission[]>
  readonly now: Instant
}): Promise<boolean> {
  const { state, log, read, now } = input
  if (state.endsWith === null || state.endingBudgetReached) return false
  let changed = false
  for (const { pool, reading } of await read(state.endsWith)) {
    const budget = state.pools?.[pool]?.budget
    if (budget?.shape === 'window' && budget.reader !== undefined) continue
    if (reading.kind !== 'reading' || now - reading.readAt > MAX_READING_AGE_MS) continue
    if (!isNews(state.poolReadings?.[pool], reading, now)) continue
    await log.append({ kind: 'pool.budget_read', at: now, pool, reading: { shape: 'window', percent: spentShare(reading.percent) } })
    changed = true
  }
  return changed
}

/** `last.readAt` is when the figure was logged, so a repeat counts only if it was measured after that. */
function isNews(last: PoolBudgetReading | undefined, reading: { readonly percent: number; readonly readAt: number }, now: Instant): boolean {
  if (last?.shape !== 'window' || last.readAt === undefined || Number(last.percent) !== reading.percent) return true
  return now - last.readAt >= REPEAT_AFTER && reading.readAt > last.readAt
}
