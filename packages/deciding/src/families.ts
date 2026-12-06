import type { Instant } from './primitives.js'

export type FamilyModel = {
  readonly id: string
  readonly version?: string
}

/** Models are ordered with the lane's preferred release first. */
export type ModelFamilyDeclaration = {
  readonly family: string
  readonly models: readonly FamilyModel[]
}

export type ModelSource = {
  readonly identity: string
  readonly readAt: Instant
}

export type FamilyLane = {
  readonly name: string
  readonly source: ModelSource
  readonly modelFamilies: readonly ModelFamilyDeclaration[]
  readonly route?: 'pass-through' | 'declared' | 'discovery' | 'catalog'
  readonly router?: boolean
}

export type ModelSelection =
  | { readonly kind: 'family'; readonly family: string }
  | {
      readonly kind: 'pin'
      readonly value: string
      readonly family?: string
      readonly version?: string
      readonly modelId?: string
    }
  | { readonly kind: 'auto' }

export type ResolutionRoute = 'pass-through' | 'declared' | 'discovery' | 'catalog'

export type ModelResolutionRecord = {
  readonly selection: ModelSelection
  readonly lane: string
  /** Model name sent to the integration harness. */
  readonly harnessModel: string
  /** Concrete model reported by the lane, or null until a pass-through report arrives. */
  readonly resolvedModel: string | null
  readonly route: ResolutionRoute
  readonly source: ModelSource
  readonly at: Instant
}

export type ModelResolution =
  | { readonly kind: 'resolved'; readonly record: ModelResolutionRecord }
  | { readonly kind: 'stop'; readonly message: string }

export type FamilyMove = {
  readonly family: string
  readonly from: string
  readonly to: string
}

const stop = (message: string): ModelResolution => ({ kind: 'stop', message })

/** Parse a selector; declared IDs disambiguate a full model ID from a family name. */
export const parseModelSelection = (
  value: string,
  declaredModelIds: readonly string[] = [],
): ModelSelection => {
  if (value === 'auto') return { kind: 'auto' }
  if (declaredModelIds.includes(value)) return { kind: 'pin', value, modelId: value }
  const pin = /^([a-z][a-z0-9_-]*)@([A-Za-z0-9._-]+)$/.exec(value)
  if (pin !== null) return { kind: 'pin', value, family: pin[1]!, version: pin[2]! }
  if (/^[a-z][a-z0-9._-]*$/.test(value) && (value.includes('.') || /-\d/.test(value))) {
    return { kind: 'pin', value, modelId: value }
  }
  if (/^[a-z][a-z0-9_-]*$/.test(value)) return { kind: 'family', family: value }
  throw new Error(`Invalid model selection: ${value}`)
}

/** Map only IDs explicitly declared by this lane; never infer a vendor family. */
export const familyForModelId = (modelId: string, lane: FamilyLane): string | null =>
  lane.modelFamilies.find((declaration) => declaration.models.some((model) => model.id === modelId))
    ?.family ?? null

const declaredIds = (lane: FamilyLane): readonly string[] =>
  lane.modelFamilies.flatMap((declaration) => declaration.models.map((model) => model.id))

const record = (
  selection: ModelSelection,
  lane: FamilyLane,
  harnessModel: string,
  resolvedModel: string | null,
  route: ResolutionRoute,
  at: Instant,
): ModelResolution => ({
  kind: 'resolved',
  record: { selection, lane: lane.name, harnessModel, resolvedModel, route, source: lane.source, at },
})

/** Complete a pass-through record when the integration reports which model served it. */
export const recordServedModel = (
  resolution: ModelResolutionRecord,
  servedModel: string,
): ModelResolutionRecord => ({ ...resolution, resolvedModel: servedModel })

const offeredIds = (lane: FamilyLane): string => {
  const ids = declaredIds(lane)
  return ids.length === 0 ? 'none declared' : ids.join(', ')
}

const resolvePin = (
  selection: Extract<ModelSelection, { kind: 'pin' }>,
  lane: FamilyLane,
  at: Instant,
): ModelResolution => {
  const declaration = selection.modelId === undefined
    ? lane.modelFamilies.find((candidate) => candidate.family === selection.family)
    : lane.modelFamilies.find((candidate) => candidate.models.some((model) => model.id === selection.modelId))
  const model = declaration?.models.find((candidate) =>
    selection.modelId === undefined
      ? candidate.version === selection.version
      : candidate.id === selection.modelId,
  )
  if (declaration === undefined || model === undefined) {
    return stop(`Model pin ${selection.value} is not offered on lane ${lane.name}; offered IDs: ${offeredIds(lane)}.`)
  }
  return record(selection, lane, model.id, model.id, 'declared', at)
}

/** Resolve one row's selection using only lane declarations and pass-through. */
export const resolveModelSelection = (
  value: string,
  lane: FamilyLane,
  at: Instant,
  resumeFrom?: ModelResolutionRecord,
): ModelResolution => {
  const selection = parseModelSelection(value, declaredIds(lane))
  if (selection.kind === 'auto') {
    return lane.router === true
      ? record(selection, lane, 'auto', 'auto', 'pass-through', at)
      : stop(`Selection auto requires a router on lane ${lane.name}.`)
  }
  if (selection.kind === 'pin') return resolvePin(selection, lane, at)
  const declaration = lane.modelFamilies.find((candidate) => candidate.family === selection.family)
  if (declaration === undefined) {
    return stop(`Model family ${selection.family} is not declared on lane ${lane.name}.`)
  }
  if (lane.route === 'pass-through') {
    const resumedModel = resumeFrom?.selection.kind === 'family' &&
      resumeFrom.selection.family === selection.family &&
      resumeFrom.lane === lane.name
      ? resumeFrom.resolvedModel
      : null
    return record(
      selection,
      lane,
      resumedModel ?? selection.family,
      resumedModel,
      'pass-through',
      at,
    )
  }
  if (lane.route === 'discovery' || lane.route === 'catalog') {
    return stop(`Route ${lane.route} has no model source connected for lane ${lane.name}.`)
  }
  const model = declaration.models[0]
  return model === undefined
    ? stop(`Model family ${selection.family} has no declared models on lane ${lane.name}.`)
    : record(selection, lane, model.id, model.id, 'declared', at)
}

/** Return the recap notice data when the same family's concrete model changed. */
export const familyMoved = (
  previous: ModelResolutionRecord,
  current: ModelResolutionRecord,
): FamilyMove | null => {
  const oldSelection = previous.selection
  const newSelection = current.selection
  if (
    oldSelection.kind !== 'family' ||
    newSelection.kind !== 'family' ||
    oldSelection.family !== newSelection.family ||
    previous.lane !== current.lane ||
    previous.resolvedModel === null ||
    current.resolvedModel === null ||
    previous.resolvedModel === current.resolvedModel
  ) return null
  return {
    family: oldSelection.family,
    from: previous.resolvedModel,
    to: current.resolvedModel,
  }
}
