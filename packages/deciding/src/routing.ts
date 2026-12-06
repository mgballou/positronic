import type { TaskId } from './primitives.js'

/** A release-table entry's target, using a family name rather than a model ID. */
export type RoutingStep = {
  readonly family: string
  readonly effort: RoutingEffort
}

type RoutingDataStep = {
  readonly family: string
  readonly effort: string
}

export type RoutingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type RoutingEntry = RoutingDataStep & {
  readonly chain: readonly RoutingDataStep[]
  readonly forbiddenFamilies?: readonly string[]
  readonly lead?: RoutingDataStep
}

export type RoutingTable = Readonly<Record<string, RoutingEntry>>

/** A row's own answer to the table: any of a family, an effort and a step-up chain. */
export type RoutingOverride = Partial<RoutingStep> & { readonly chain?: readonly RoutingStep[] }

export type RoutingRow = {
  readonly workKind: string
  readonly override?: RoutingOverride
}

export type RoutingSelection = RoutingStep & {
  readonly workKind: string
  readonly chain: readonly RoutingStep[]
  readonly source: 'table' | 'override' | 'step-up'
  readonly forbiddenFamilies: readonly string[]
}

/**
 * **Which layer chose the family and effort a start recorded.** The table, a
 * row's routing override or a step-up when the route stands; otherwise the
 * row's own `agent`, its class's entry or `taskAgents.default`, because those
 * win over the route and the record has to name what started.
 */
export type RoutingSource =
  | RoutingSelection['source']
  | 'row-agent'
  | 'class-agent'
  | 'default-agent'

/** The `routing.resolved` payload: the family and effort a start used, and who chose them. */
export type RoutingResolutionRecord = {
  readonly kind: 'routing.resolved'
  readonly task: TaskId
  readonly workKind: string
  readonly model: string
  readonly effort: RoutingEffort
  readonly source: RoutingSource
  /**
   * The runner-chain link the start took, set only past the first. It is a
   * fallback — a faulted, full or spent runner — and says so apart from
   * `source`, because a fallback is not a step-up along the work kind's chain.
   */
  readonly chainIndex?: number
}

/** What a start command carries: the same answer its `routing.resolved` records. */
export type DispatchRouting = Omit<RoutingResolutionRecord, 'kind' | 'task'>

/** Whether the table has an entry for this work kind. */
export const isRoutedWorkKind = (workKind: string, table: RoutingTable): boolean =>
  Object.hasOwn(table, workKind)

/**
 * **The route for a row, or `undefined` for a work kind the table lacks.**
 *
 * It neither throws nor checks forbidden families, because `decide` builds
 * chains from it for every queued row on every tick, and one misspelled row
 * must be refused by name rather than end the tick for its neighbours. The
 * final link is checked by `forbiddenUseWhy` once row, class and default have
 * had their say.
 */
export function selectRoute(row: RoutingRow, table: RoutingTable): RoutingSelection | undefined {
  if (!isRoutedWorkKind(row.workKind, table)) return undefined
  const entry = table[row.workKind]
  if (entry === undefined) return undefined

  const override = row.override
  const base = asStep(entry)
  return {
    workKind: row.workKind,
    family: override?.family ?? base.family,
    effort: override?.effort ?? base.effort,
    chain: override?.chain ?? entry.chain.map(asStep),
    source: override === undefined ? 'table' : 'override',
    forbiddenFamilies: entry.forbiddenFamilies ?? [],
  }
}

export function routeFor(row: RoutingRow, table: RoutingTable): RoutingSelection {
  const selection = selectRoute(row, table)
  if (selection === undefined) throw new Error(`no routing entry for work kind: ${row.workKind}`)
  assertAllowed(selection)
  return selection
}

/**
 * Select the next configured step and refuse once the chain is exhausted.
 *
 * A Fable step needs `fableEnabled: true`, the caller's reading of
 * `supervision.fable.enabled`. It fails closed: left out, Fable is refused,
 * because Fable "never runs by accident" (proposal 014, §6).
 */
export function stepUp(
  selection: RoutingSelection,
  _table: RoutingTable,
  options: { readonly fableEnabled?: boolean } = {},
): RoutingSelection {
  const [next, ...chain] = selection.chain
  if (next === undefined) throw new Error('no step-up remains in the routing chain')
  if (isFable(next.family) && options.fableEnabled !== true) {
    throw new Error(`${selection.workKind} step-up to ${next.family} needs supervision.fable.enabled`)
  }

  const stepped: RoutingSelection = {
    ...next,
    workKind: selection.workKind,
    chain,
    source: 'step-up',
    forbiddenFamilies: selection.forbiddenFamilies,
  }
  assertAllowed(stepped)
  return stepped
}

/** Convert a resolved selection into its `routing.resolved` payload. */
export function toResolutionRecord(
  task: TaskId,
  workKind: string,
  selection: RoutingSelection,
): RoutingResolutionRecord {
  return {
    kind: 'routing.resolved',
    task,
    workKind,
    model: selection.family,
    effort: selection.effort,
    source: selection.source,
  }
}

/**
 * **Why this work kind may not run on this model, or `null`.**
 *
 * A forbidden family matches the whole lower-cased name or one of its
 * hyphenated parts, so `luna` forbids `gpt-6.1-luna` and `gpt-6-luna` alike:
 * the table names a family, and a row or class names a model ID.
 */
export function forbiddenUseWhy(
  workKind: string,
  forbiddenFamilies: readonly string[],
  model: string,
): string | null {
  const name = model.toLowerCase()
  const parts = name.split(/[^a-z0-9.]+/)
  const family = forbiddenFamilies.find((f) => name === f || parts.includes(f))
  return family === undefined
    ? null
    : `${workKind} work cannot use ${model}: the routing table forbids ${family}`
}

function assertAllowed(selection: RoutingSelection): void {
  const why = forbiddenUseWhy(selection.workKind, selection.forbiddenFamilies, selection.family)
  if (why !== null) throw new Error(why)
}

/** Whether a family is Fable, which only `supervision.fable.enabled` may select. */
export function isFable(family: string): boolean {
  return family.toLowerCase().split(/[^a-z0-9.]+/).includes('fable')
}

/**
 * The provider a routed family belongs to. A step-up outside `deep` stays on
 * the provider the row runs on, so an unknown family is its own provider: it
 * matches no other, and no step-up reaches it by accident.
 */
export function providerOf(family: string): string {
  const name = family.toLowerCase()
  if (name.startsWith('gpt')) return 'openai'
  if (name.startsWith('claude') || ['haiku', 'sonnet', 'opus', 'fable'].includes(name)) return 'anthropic'
  return name
}

function asStep(step: RoutingDataStep): RoutingStep {
  if (!isEffort(step.effort)) throw new Error(`unknown routing effort: ${step.effort}`)
  return { family: step.family, effort: step.effort }
}

function isEffort(value: string): value is RoutingEffort {
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(value)
}
