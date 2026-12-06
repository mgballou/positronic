import type { CodexUsagePrint, Instant } from '../../../packages/deciding/src/index.js'
import { codexWeekOf, codexWindowPercent } from '../../../packages/deciding/src/index.js'

export type CodexBudgetReading = {
  readonly percent: number | null
  readonly readAt?: Instant | null
  readonly week?: number
  readonly weekResetsAt?: Instant | null
}

/** Normalize Codex's session usage print with the deciding package's window rules. */
export function codexBudgetOf(
  print: CodexUsagePrint & { readonly readAt?: Instant | null },
): CodexBudgetReading | null {
  const window = codexWindowPercent(print)
  if (window === null) return null
  const week = codexWeekOf(print)
  return {
    percent: window.percent,
    ...(print.readAt === undefined ? {} : { readAt: print.readAt }),
    ...(week === null ? {} : week),
  }
}

export function codexBudgetReader(
  read: (at: Instant) => Promise<CodexUsagePrint & { readonly readAt?: Instant | null }>,
  now: () => Instant,
): () => Promise<CodexBudgetReading | null> {
  return async () => {
    try {
      return codexBudgetOf(await read(now()))
    } catch {
      return null
    }
  }
}
