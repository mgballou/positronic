/**
 * Runner-neutral usage evidence.
 *
 * A percentage of a provider window, a token count, an AIC balance and a
 * dollar amount are different facts. Keeping the unit beside the number is
 * what prevents a runner with a non-dollar allowance from becoming a fake
 * dollar measurement.
 */

import type { Instant } from './primitives.js'

export const USAGE_UNITS = ['dollars', 'tokens', 'aic', 'percent'] as const
export type UsageUnit = (typeof USAGE_UNITS)[number]

export const USAGE_RUNNERS = ['claude', 'codex', 'pi', 'cursor', 'copilot', 'agy'] as const
export type UsageRunner = (typeof USAGE_RUNNERS)[number]

/** The name and config path distinguish installs sharing one machine. */
export type InstallIdentity = {
  readonly agent: string
  /** Absolute path to this install's `assistant.config.json`. */
  readonly configPath: string
}

/** One reading, including an explicit reason when its value was unavailable. */
export type RunnerUsageReading = {
  readonly install: InstallIdentity
  readonly runner: UsageRunner
  readonly unit: UsageUnit
  /** Provider window name, such as `5h`, `7d`, `session` or `account`. */
  readonly window: string
  readonly used: number | null
  readonly remaining: number | null
  readonly resetAt: Instant | null
  readonly readAt: Instant
  /** The local instrument or file that supplied the reading. */
  readonly source: string
  /** `null` means the reading's value was available. It is never a zero. */
  readonly unavailableReason: string | null
}

export type UsageLedger = {
  readonly install: InstallIdentity
  readonly readings: readonly RunnerUsageReading[]
}

export const sameInstall = (a: InstallIdentity, b: InstallIdentity): boolean =>
  a.agent === b.agent && a.configPath === b.configPath

export const emptyUsageLedger = (install: InstallIdentity): UsageLedger => ({
  install,
  readings: [],
})

/**
 * Add only evidence belonging to this install. A reading from another config
 * is ignored rather than silently charged to the ledger that happened to be
 * in memory beside it.
 */
export const appendUsage = (ledger: UsageLedger, reading: RunnerUsageReading): UsageLedger =>
  sameInstall(ledger.install, reading.install)
    ? { ...ledger, readings: [...ledger.readings, reading] }
    : ledger
