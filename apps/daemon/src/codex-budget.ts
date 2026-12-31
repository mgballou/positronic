import type { CodexAccountSnapshot, CodexUsagePrint, Instant, PoolBudgetConfig, ReaderShareTerms, RunState } from '../../../packages/deciding/src/index.js'
import { codexBaseWindow, codexWeekOf, codexWindowPercent, hours, readerKindForPool, spentShare, TASK_AGENT_KINDS, windowDurations } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import type { AdmissionReading } from './admission.js'
import type { CodexAccountReader } from './codex-account.js'

export type CodexPoolReader = (
  pool: string, at: Instant, budget: PoolBudgetConfig, terms: ReaderShareTerms, kind: 'codex',
) => Promise<AdmissionReading>

export type CodexBudgetReading = {
  readonly percent: number | null
  readonly readAt?: Instant | null
  readonly week?: number
  readonly weekResetsAt?: Instant | null
  readonly baseWindow: 'week' | 'five-hour' | null
}

/** Normalize Codex's session usage print with the deciding package's window rules. */
export function codexBudgetOf(
  print: CodexUsagePrint & { readonly readAt?: Instant | null },
): CodexBudgetReading | null {
  const window = codexWindowPercent(print)
  if (window === null) return null
  const week = codexWeekOf(print)
  return {
    // Every measured window rolled over. This is a complete reading for admission.
    percent: window.percent ?? 0,
    baseWindow: codexBaseWindow(print, window.percent),
    ...(print.readAt === undefined ? {} : { readAt: print.readAt }),
    ...(week === null ? {} : week),
  }
}

export function codexBudgetReader(
  read: (at: Instant) => Promise<CodexUsagePrint & { readonly readAt?: Instant | null }>,
  now: () => Instant,
  currentAccount: () => CodexAccountSnapshot | undefined,
): () => Promise<CodexBudgetReading | null> {
  return async () => {
    try {
      const print = await read(now())
      const account = currentAccount()
      if (account !== undefined && (print.readAt == null || print.readAt < account.readAt ||
        (print.planType !== undefined && account.planType !== null && print.planType !== account.planType) ||
        windowDurations((print.windows ?? []).map((window) => window.window_minutes ?? null)) !==
          windowDurations(account.windows.map((window) => window.minutes)))) return null
      return codexBudgetOf(print)
    } catch {
      return null
    }
  }
}

/** Refresh the pool projections before deciding, even when no task is running or queued. */
export async function recordCodexPools(input: {
  readonly log: EventLog
  readonly state: RunState
  readonly now: Instant
  readonly terms: ReaderShareTerms
  readonly readAccount: CodexAccountReader
  readonly maxAge: number
  readonly readPool: CodexPoolReader
}): Promise<boolean> {
  const { log, state, now, terms } = input
  const pools = Object.entries(state.pools ?? {}).filter(([pool, config]) =>
    config.budget?.shape === 'window' && readerKindForPool(pool, state.taskAgents, TASK_AGENT_KINDS, state.pools) === 'codex')
  if (pools.length === 0) return false
  // A pool that names a reader may be another account, so this account's plan says nothing about its limits.
  const ownPools = pools.filter(([, config]) => config.budget?.shape === 'window' && config.budget.reader === undefined).map(([name]) => name)

  const reading = await input.readAccount(input.maxAge)
  const previous = state.codexAccount
  let changed = false
  if (reading !== null && (previous === undefined || reading.readAt > previous.readAt)) {
    const previousPlanType = previous?.planType ?? state.lastKnownCodexPlan
    const account = reading.account
    const planChanged = previousPlanType != null && account.planType !== null && account.planType !== previousPlanType
    const windowsChanged = previous !== undefined &&
      windowDurations(previous.windows.map((window) => window.minutes)) !== windowDurations(account.windows.map((window) => window.minutes))
    await log.append({
      kind: 'codex.account_read', at: now, account,
      ...(planChanged ? { previousPlanType } : {}),
      ...((planChanged || windowsChanged) && ownPools.length > 0 ? { replaceLimits: { pools: ownPools, until: reading.limit.resetsAt ?? now } } : {}),
    })
    changed = true
  }
  for (const [pool, config] of pools) {
    if (config.budget?.shape !== 'window' || config.budget.reader !== undefined) continue
    const measured = await input.readPool(pool, now, config.budget, terms, 'codex')
    if (measured.kind !== 'reading') continue
    const prior = state.poolReadings?.[pool]
    if (prior?.shape === 'window' && prior.readAt === measured.readAt && prior.percent === measured.percent &&
      prior.paceGap === measured.paceGap && prior.held === measured.heldBy) continue
    const { percent, paceGap, heldBy: held } = measured
    await log.append({
      kind: 'pool.budget_read', pool, at: measured.readAt,
      reading: { shape: 'window', percent: spentShare(percent),
        ...(paceGap === undefined ? {} : { paceGap }), ...(held === undefined ? {} : { held }) },
    })
    changed = true
  }
  return changed
}

export function resetExpiryNotice(account: CodexAccountSnapshot | undefined, now: Instant) {
  const credit = account?.resetCredits
  if (credit == null || credit.availableCount === 0 || credit.expiresAt === null) return null
  if (credit.expiresAt <= now || credit.expiresAt - now > hours(48)) return null
  return {
    receipt: `codex-reset-expiry-${credit.expiresAt}`,
    body: `A banked Codex usage reset expires at ${new Date(credit.expiresAt).toISOString()}. You can use it from the Codex account controls.`,
  }
}
