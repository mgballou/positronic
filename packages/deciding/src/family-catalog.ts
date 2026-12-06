import type { Instant } from './primitives.js'
import {
  parseModelSelection,
  type FamilyLane,
  type ModelResolution,
  type ModelSelection,
} from './families.js'

/** The shape of `ModelCatalog` in @positronic/records, restated for the pure core. */
export type ReleaseCatalog = {
  readonly version: 1
  readonly lane: string
  readonly models: readonly {
    readonly id: string
    readonly family: string
    readonly version?: string | undefined
    readonly roles: readonly string[]
    readonly blocked?: boolean | undefined
    readonly source: string
  }[]
}

const stop = (message: string): ModelResolution => ({ kind: 'stop', message })

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/

/** The parser accepts a full ID only while it is offered; keep a removed one as its pin. */
const parseCatalogSelection = (value: string, catalog: ReleaseCatalog): ModelSelection => {
  try {
    return parseModelSelection(value, catalog.models.map((model) => model.id))
  } catch (error) {
    if (MODEL_ID.test(value)) return { kind: 'pin', value, modelId: value }
    throw error
  }
}

const record = (
  selection: ModelSelection,
  lane: FamilyLane,
  resolvedModel: string,
  route: 'catalog' | 'pass-through',
  at: Instant,
): ModelResolution => ({
  kind: 'resolved',
  record: {
    selection,
    lane: lane.name,
    harnessModel: resolvedModel,
    resolvedModel,
    route,
    source: lane.source,
    at,
  },
})

/** Resolve one family or pin from a lane's release catalog, without a list call. */
export const resolveCatalogModelSelection = (
  value: string,
  lane: FamilyLane,
  catalog: ReleaseCatalog,
  at: Instant,
): ModelResolution => {
  if (catalog.lane !== lane.name) {
    return stop(`Model catalog lane mismatch for lane ${lane.name}; got ${catalog.lane}.`)
  }

  const selection = parseCatalogSelection(value, catalog)
  if (selection.kind === 'auto') {
    return lane.router === true
      ? record(selection, lane, 'auto', 'pass-through', at)
      : stop(`Selection auto requires a router on lane ${lane.name}.`)
  }

  if (selection.kind === 'pin') {
    const model = catalog.models.find((candidate) =>
      candidate.blocked !== true &&
      (selection.modelId === undefined
        ? candidate.family === selection.family && candidate.version === selection.version
        : candidate.id === selection.modelId),
    )
    return model === undefined
      ? stop(`Model pin ${selection.value} is not offered in the release catalog for lane ${lane.name}.`)
      : record(selection, lane, model.id, 'catalog', at)
  }

  const model = catalog.models.find(
    (candidate) => candidate.blocked !== true && candidate.roles.includes(selection.family),
  )
  return model === undefined
    ? stop(`Model family ${selection.family} is not offered in the release catalog for lane ${lane.name}.`)
    : record(selection, lane, model.id, 'catalog', at)
}
