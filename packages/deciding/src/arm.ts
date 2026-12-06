/** Runner-neutral contracts for independently metered usage arms. */

import type { ArmAdapterName, ArmConfig, ArmsConfig, ArmUnit } from './config.js'
import type { Instant } from './primitives.js'

/**
 * **The seam keeps its own name for a point in time, and that point is the
 * core's `Instant` — epoch milliseconds, never an ISO string.**
 *
 * It was a string until `readingIsCompatible` was read closely: it orders
 * timestamps with `<=` and `>`, which on strings is a lexicographic compare
 * wearing a time compare's clothes. That is right only while every adapter
 * emits byte-identical ISO — same zone, same precision — and three vendors
 * feed this seam. `2026-09-20T20:00:00Z`, `...:00.000Z` and
 * `2026-09-20T16:00:00-04:00` are one instant in three spellings, and the
 * wrong answer here schedules a run against an arm whose window has already
 * reset, silently, because `armHasRoom` sits on top of it.
 *
 * So an adapter converts its vendor's format to milliseconds **once, at the
 * boundary**, and nothing downstream parses a date.
 */
export type ArmInstant = Instant

export type ArmReading = {
  readonly unit: ArmUnit
  readonly spent: number | null
  readonly quota: number | null
  readonly windowStartedAt: ArmInstant
  readonly nextResetAt: ArmInstant | null
  readonly readAt: ArmInstant
  readonly source: string
}

export type ModelCapability = {
  readonly id: string
  readonly roles: readonly string[]
  readonly blocked?: boolean
}

export type ArmAdapter = {
  readonly read: (ctx: { readonly now: ArmInstant }) => Promise<ArmReading | null>
  /** Dynamic surfaces implement this; static surfaces may provide capabilities instead. */
  readonly discover?: (ctx: { readonly now: ArmInstant }) => Promise<readonly ModelCapability[]>
  readonly capabilities?: readonly ModelCapability[]
  readonly start: (request: {
    readonly model: string
    readonly cwd: string
    readonly args: readonly string[]
  }) => Promise<{ readonly runner: string }>
}

export type ArmAdapters = Readonly<Record<string, ArmAdapter>>

/**
 * **An arm that declares its models rather than discovering them.** Its
 * discovery is `capabilities` read back, which is why it has no `discover`.
 *
 * It reads no meter: `read` answers `null`, which `armHasRoom` takes as no
 * room, and nothing in the supervisor calls it — the windows are read by
 * `readPoolWindow`. Nor does it start anything: the runner starts through the
 * harness on the model this resolves, so `start` refuses rather than pretend.
 */
export const staticArmAdapter = (arm: ArmConfig): ArmAdapter => ({
  read: () => Promise.resolve(null),
  capabilities: (arm.capabilities ?? []).map((capability) => ({
    id: capability.id,
    roles: capability.roles,
    ...(capability.blocked === undefined ? {} : { blocked: capability.blocked }),
  })),
  start: () =>
    Promise.reject(new Error('a static arm starts nothing; the harness starts the runner')),
})

/**
 * **Every name in `ARM_ADAPTERS`, mapped to code.** Typed over the name list,
 * so adding a name without an implementation does not compile, and the schema
 * has already refused a name that is not on the list.
 */
const ARM_ADAPTER_REGISTRY: Readonly<Record<ArmAdapterName, (arm: ArmConfig) => ArmAdapter>> = {
  static: staticArmAdapter,
  'legacy-window': staticArmAdapter,
}

export const armAdapterFor = (arm: ArmConfig): ArmAdapter =>
  ARM_ADAPTER_REGISTRY[arm.adapter](arm)

/** The `arms` seam: one adapter per configured arm, keyed as the config keys them. */
export const armAdaptersFor = (arms: ArmsConfig | undefined): ArmAdapters =>
  Object.fromEntries(
    Object.entries(arms ?? {}).map(([name, arm]) => [name, armAdapterFor(arm)]),
  )

export type CapabilityCache = {
  readonly discoveredAt: ArmInstant
  readonly capabilities: readonly ModelCapability[]
  /**
   * The same moment spelled for a person reading the file, because
   * `discoveredAt` on its own is a bare epoch number. **Nothing reads this and
   * nothing compares it** — it is written and never looked at again.
   */
  readonly discoveredAtReadable?: string
}

export const CAPABILITY_CACHE_MAX_AGE_MS = 15 * 60 * 1000

/** Resolve a role to the adapter's stable, already-prioritized capability list. */
export const capabilityForRole = (
  capabilities: readonly ModelCapability[],
  role: string,
): ModelCapability | null =>
  capabilities.find((capability) => !capability.blocked && capability.roles.includes(role)) ??
  null

/** A direct model remains valid for static and pre-discovery configurations. */
export const modelForAgent = (
  chosen: { readonly model?: string; readonly role?: string },
  capabilities: readonly ModelCapability[] | null,
): string | null => {
  if (chosen.model !== undefined) return chosen.model
  if (chosen.role === undefined || capabilities === null) return null
  return capabilityForRole(capabilities, chosen.role)?.id ?? null
}

export const capabilityCacheIsFresh = (
  cache: CapabilityCache,
  now: ArmInstant,
  maxAgeMs = CAPABILITY_CACHE_MAX_AGE_MS,
): boolean => {
  // `now` is an `Instant`, so `instant()` has already refused a non-finite one.
  // `discoveredAt` is read back off disk, where a file written before this was a
  // number still parses as JSON and arrives as a string, so it is still guarded.
  const discovered = cache.discoveredAt
  return Number.isFinite(discovered) && now >= discovered && now - discovered < maxAgeMs
}

export const capabilitiesFromAdapter = async (
  adapter: ArmAdapter,
  now: ArmInstant,
): Promise<readonly ModelCapability[]> =>
  adapter.discover === undefined ? (adapter.capabilities ?? []) : adapter.discover({ now })

export const readingIsCompatible = (
  reading: ArmReading | null,
  unit: ArmUnit,
  now: ArmInstant,
): boolean => {
  if (reading === null || reading.unit !== unit) return false
  return reading.readAt <= now && (reading.nextResetAt === null || reading.nextResetAt > now)
}

export const spentPct = (reading: ArmReading): number | null => {
  if (reading.spent === null || reading.quota === null || reading.quota <= 0) return null
  return (reading.spent / reading.quota) * 100
}

/**
 * **`unit` is the arm's own, from `quota.unit`, never the reading's.** Checked
 * against itself, a unit cannot fail to match, and a meter answering in `aic`
 * for an arm budgeted in `usd` would read as room.
 */
export const armHasRoom = (
  reading: ArmReading | null,
  spendPctLimit: number,
  now: ArmInstant,
  unit: ArmUnit,
): boolean => {
  if (reading === null || !readingIsCompatible(reading, unit, now)) return false
  if (reading.unit === 'seat' || reading.quota === null) return true
  const spent = spentPct(reading)
  return spent !== null && spent < spendPctLimit
}
