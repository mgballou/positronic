import type { ArmInstant, ArmReading, ModelCapability } from './arm.js'

/** A small, host-independent result from asking whether a harness can proceed. */
export type AdapterReadiness =
  | { readonly kind: 'ready' }
  | { readonly kind: 'usage-limit'; readonly retryFace: string | null }
  | { readonly kind: 'choice'; readonly options: number; readonly text?: string }
  | { readonly kind: 'refusal'; readonly detail?: string }
  | { readonly kind: 'unreadable'; readonly detail: string }

export type AdapterStartRequest = {
  /** Stable instance-local agent name; absent for discovery and standalone kit calls. */
  readonly name?: string
  readonly model: string
  readonly effort?: string
  readonly cwd: string
  readonly args: readonly string[]
  /** Runner-specific variables to apply alongside the adapter's launch settings. */
  readonly env?: Readonly<Record<string, string>>
  /** Retry ordinal for crash-safe idempotent launches. */
  readonly attempt?: number
  /**
   * Files the pane sources, in order, before the agent starts: the chosen
   * agent's `envFile`, then its `settings`. Paths only — a file's contents
   * never travel through a request, an event or a log. Absent when the agent
   * names none.
   */
  readonly sourceFiles?: readonly string[]
}

export type AdapterStartResult = { readonly runner: string }

export type DiscoveredModelPrice = {
  readonly inputPerMillionTokens: number | null
  readonly outputPerMillionTokens: number | null
}

/** Provider-supplied model metadata, with unavailable fields represented as null. */
export type DiscoveredModel = ModelCapability & {
  readonly family: string | null
  readonly version: string | null
  readonly contextWindow: number | null
  readonly price: DiscoveredModelPrice | null
}

/** The integration seam. Implementations own vendor and harness I/O. */
export type IntegrationAdapter = {
  readonly discover?: (ctx: { readonly now: ArmInstant }) => Promise<readonly ModelCapability[]>
  /** Models declared by configuration; catalog-backed lanes still validate these against their catalog. */
  readonly declarations?: readonly ModelCapability[]
  readonly start: (request: AdapterStartRequest) => Promise<AdapterStartResult>
  readonly readiness: (observation: string) => AdapterReadiness
  readonly usage: (observation: string, ctx: { readonly now: ArmInstant }) => ArmReading | null
}

export type DiscoveryCache<T> = {
  readonly discoveredAt: ArmInstant
  readonly value: T
}

export type DiscoveryRefresh<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure' }

export type DiscoveryState<T> = {
  readonly cache: DiscoveryCache<T> | null
  readonly stale: boolean
}

export const DISCOVERY_CACHE_MAX_AGE_MS = 15 * 60 * 1000

/** Cache time is lane-local: callers keep one state per integration lane. */
export const discoveryCacheIsFresh = <T>(
  cache: DiscoveryCache<T>,
  now: ArmInstant,
  maxAgeMs = DISCOVERY_CACHE_MAX_AGE_MS,
): boolean =>
  Number.isFinite(cache.discoveredAt) &&
  now >= cache.discoveredAt &&
  now - cache.discoveredAt < maxAgeMs

/** Apply a refresh result without discarding a last-known-good list on failure. */
export const applyDiscoveryRefresh = <T>(
  previous: DiscoveryCache<T> | null,
  now: ArmInstant,
  refresh: DiscoveryRefresh<T>,
): DiscoveryState<T> =>
  refresh.kind === 'success'
    ? { cache: { discoveredAt: now, value: refresh.value }, stale: false }
    : { cache: previous, stale: previous !== null }

/** The unknown-model recovery gets one refresh per resolution attempt. */
export const shouldRefreshAfterUnknownModel = (refreshAlreadyAttempted: boolean): boolean =>
  !refreshAlreadyAttempted

/** A lane without a list call reads its release catalog through this same discovery seam. */
export const discoverIntegrationModels = async (
  adapter: IntegrationAdapter,
  ctx: { readonly now: ArmInstant },
  catalog: () => Promise<readonly ModelCapability[]>,
): Promise<readonly ModelCapability[]> => {
  if (adapter.declarations !== undefined) {
    const catalogModels = await catalog()
    return catalogModels.map((model) => {
      const declaration = adapter.declarations?.find(({ id }) => id === model.id)
      return declaration === undefined ? model : { ...declaration, ...model }
    })
  }
  return adapter.discover === undefined ? catalog() : adapter.discover(ctx)
}
