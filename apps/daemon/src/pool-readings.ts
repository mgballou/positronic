import { POOL_READING_MAX_AGE, readerKindForPool, spentShare, TASK_AGENT_KINDS } from '../../../packages/deciding/src/index.js'
import type { Instant, PoolBudgetReading, PoolReaderConfig, ReaderShareTerms, RunState } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import type { AdmissionReading } from './admission.js'
import type { BootDependencies } from './main.js'
import { POOL_READER_INTERVAL } from './pool-reader.js'

type Window = Extract<PoolBudgetReading, { shape: 'window' }>
type Meter = Extract<PoolBudgetReading, { shape: 'metered' }>

function windowReading(answer: AdmissionReading, prior: Window | undefined, now: Instant): Window | null {
  if (answer.kind === 'unavailable' && answer.pending) return null
  if (answer.kind !== 'reading' || answer.codexFallback || now - answer.readAt > POOL_READING_MAX_AGE ||
    (answer.resetsAt != null && answer.resetsAt <= now)) {
    const lastReadAt = prior?.percent == null ? prior?.lastReadAt : prior.readAt
    const fallback = answer.kind === 'reading' && answer.codexFallback && now - answer.readAt <= POOL_READING_MAX_AGE
      ? { percent: spentShare(answer.percent), readAt: answer.readAt, ...(answer.heldBy === undefined ? {} : { held: answer.heldBy }) } : undefined
    if (prior?.percent === null && prior.codexFallback?.percent === fallback?.percent &&
      prior.codexFallback?.held === fallback?.held && prior.codexFallback?.readAt === fallback?.readAt) return null
    return { shape: 'window', configuredReader: true, percent: null, readAt: now, ...(lastReadAt === undefined ? {} : { lastReadAt }),
      ...(fallback === undefined ? {} : { codexFallback: fallback }) }
  }
  const { readAt, window, resetsAt, paceGap, reportedPercent, limitPct, heldBy: held } = answer
  const percent = spentShare(answer.percent)
  if (prior?.percent === percent && prior.window === window && prior.resetsAt === resetsAt &&
    prior.reportedPercent === reportedPercent && prior.limitPct === limitPct && prior.held === held && prior.paceGap === paceGap && readAt - (prior.readAt ?? readAt) < POOL_READER_INTERVAL) return null
  return { shape: 'window', configuredReader: true, percent, readAt, ...(window === undefined ? {} : { window }),
    ...(resetsAt === undefined ? {} : { resetsAt }), ...(held === undefined ? {} : { held }),
    ...(reportedPercent === undefined ? {} : { reportedPercent }), ...(limitPct === undefined ? {} : { limitPct }),
    ...(paceGap === undefined ? {} : { paceGap }) }
}

function meterReading(answer: { readonly leftUsd: number | null; readonly readAt: Instant }, prior: Meter | undefined): Meter | null {
  const { leftUsd, readAt } = answer
  if (prior?.leftUsd === leftUsd && (leftUsd === null || readAt - (prior.readAt ?? readAt) < POOL_READER_INTERVAL)) return null
  const lastKnown = prior?.leftUsd == null ? prior?.lastReadAt : prior.readAt
  const lastReadAt = leftUsd === null ? lastKnown : undefined
  return { shape: 'metered', leftUsd, readAt, ...(lastReadAt === undefined ? {} : { lastReadAt }) }
}

/** Use the same cached command as admission. A complete refusal invalidates the last usable figure. */
export async function recordReaderPools(input: {
  readonly log: EventLog
  readonly state: RunState
  readonly now: () => Instant
  readonly terms: ReaderShareTerms
  readonly readPool: NonNullable<BootDependencies['readPoolBudget']>
  readonly readCredit: (reader: PoolReaderConfig) => Promise<{ readonly leftUsd: number | null; readonly readAt: Instant } | 'pending'>
}): Promise<boolean> {
  const { state, terms, log } = input
  const at = input.now()
  const samples = await Promise.all(Object.entries(state.pools ?? {}).map(async ([pool, config]) => {
    const { budget } = config
    const prior = state.poolReadings?.[pool]
    if (budget?.shape === 'window' && budget.reader !== undefined) {
      const kind = readerKindForPool(pool, state.taskAgents, TASK_AGENT_KINDS, state.pools)
      const answer = await input.readPool(pool, at, budget, terms, kind)
        .catch((): AdmissionReading => ({ kind: 'unavailable' }))
      return { pool, reading: (now: Instant) => windowReading(answer, prior?.shape === 'window' ? prior : undefined, now) }
    }
    if (budget?.shape === 'metered' && budget.reader !== undefined) {
      const answer = await input.readCredit(budget.reader)
      if (answer !== 'pending') return { pool, reading: () => meterReading(answer, prior?.shape === 'metered' ? prior : undefined) }
    }
    return null
  }))
  let changed = false
  for (const sample of samples) {
    if (sample === null) continue
    const now = input.now()
    const measured = sample.reading(now)
    if (measured === null) continue
    const { readAt, ...reading } = measured
    await log.append({ kind: 'pool.budget_read', pool: sample.pool, at: readAt ?? now, reading })
    changed = true
  }
  return changed
}
