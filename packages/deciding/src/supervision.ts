/** Pure, row-local progress supervision. Observation values are measured by a caller. */

export type SupervisionLevel = 'careful' | 'normal' | 'deep'
export type FileState = { readonly path: string; readonly hash: string }
export type CheckResult = { readonly passing: number; readonly failing: readonly string[] }
export type ScreenshotResult = { readonly view: string; readonly difference: number }

export type Observation = {
  readonly toolCalls: number
  readonly actions: readonly string[]
  readonly errors: readonly string[]
  readonly commits: readonly string[]
  readonly diff: readonly FileState[]
  readonly outputs: readonly string[]
  readonly check?: CheckResult
  readonly selfChecks?: number
  readonly screenshot?: ScreenshotResult
  readonly spend?: number
  /** True means the observation arrived after the plan's estimated minutes. */
  readonly plannedMinutesElapsed?: boolean
}

export type ProgressSignal =
  | { readonly kind: 'new-commit'; readonly evidence: string }
  | { readonly kind: 'new-diff-ground'; readonly evidence: string }
  | { readonly kind: 'check-moved'; readonly evidence: string }
  | { readonly kind: 'self-check-moved'; readonly evidence: string }
  | { readonly kind: 'screenshot-differed'; readonly evidence: string }
  | { readonly kind: 'new-output'; readonly evidence: string }

/** Progress in a run log. Older writers put the complete screen in evidence. */
export type LoggedProgressSignal = ProgressSignal | {
  readonly kind: 'new-output'
  readonly digest: string
  /** The last line, for the recovery prompt that shows recent log records. */
  readonly excerpt: string
}

export type StallSignal = {
  readonly kind:
    | 'same-action'
    | 'same-error'
    | 'old-state'
    | 'same-check'
    | 'flat-screenshot'
    | 'no-progress-window'
  readonly count: number
  readonly evidence: string
}

export const SUPERVISION_THRESHOLDS = {
  careful: { action: 3, error: 3, oldState: 2, check: 3, screenshot: 3, window: 40 },
  normal: { action: 4, error: 3, oldState: 2, check: 4, screenshot: 3, window: 80 },
  deep: { action: 5, error: 4, oldState: 3, check: 6, screenshot: 4, window: 150 },
} as const

export const SUPERVISION_SCREENSHOT_FLOOR = 0.05

export const SUPERVISION_SPEND_SHARES = {
  careful: 0.1,
  normal: 0.2,
  deep: 0.35,
} as const

/** Return row-record changes that show forward movement across the sequence. */
export function progressOf(observations: readonly Observation[]): readonly ProgressSignal[] {
  const signals: ProgressSignal[] = []
  const seenCommits = new Set<string>()
  const seenOutputs = new Set<string>()
  const seenContent = new Map<string, Set<string>>()
  let previous: Observation | undefined
  for (const current of observations) {
    if (previous !== undefined) collectAdjacentProgress(previous, current, signals)
    for (const commit of current.commits) {
      if (!seenCommits.has(commit)) signals.push({ kind: 'new-commit', evidence: commit })
      seenCommits.add(commit)
    }
    for (const file of current.diff) {
      const hashes = seenContent.get(file.path) ?? new Set<string>()
      const before = previous?.diff.some((old) => old.path === file.path) ?? false
      if (!before || !hashes.has(file.hash)) {
        signals.push({ kind: 'new-diff-ground', evidence: `${file.path}:${file.hash}` })
      }
      hashes.add(file.hash)
      seenContent.set(file.path, hashes)
    }
    for (const output of current.outputs) {
      if (!seenOutputs.has(output)) signals.push({ kind: 'new-output', evidence: output })
      seenOutputs.add(output)
    }
    previous = current
  }
  return signals
}

function collectAdjacentProgress(
  previous: Observation,
  current: Observation,
  signals: ProgressSignal[],
): void {
  if (current.check !== undefined && previous.check !== undefined) {
    const passedMore = current.check.passing > previous.check.passing
    const failuresChanged = signature(current.check.failing) !== signature(previous.check.failing)
    if (passedMore || failuresChanged) {
      signals.push({ kind: 'check-moved', evidence: signature(current.check.failing) })
    }
  }
  if ((current.selfChecks ?? 0) > (previous.selfChecks ?? 0)) {
    signals.push({ kind: 'self-check-moved', evidence: String(current.selfChecks) })
  }
  if (
    current.screenshot !== undefined &&
    previous.screenshot?.view === current.screenshot.view &&
    current.screenshot.difference > SUPERVISION_SCREENSHOT_FLOOR
  ) {
    signals.push({ kind: 'screenshot-differed', evidence: current.screenshot.view })
  }
}

/** Return threshold-crossing stall evidence from a row's accumulated observations. */
export function stallOf(
  observations: readonly Observation[],
  level: SupervisionLevel,
): readonly StallSignal[] {
  if (observations.length === 0) return []
  const latest = observations.at(-1)
  if (latest === undefined) return []
  const limits = SUPERVISION_THRESHOLDS[level]
  const stalls: StallSignal[] = []
  addRepeated(stalls, 'same-action', latest.actions, limits.action)
  addRepeated(stalls, 'same-error', latest.errors.map(normalizeError), limits.error)
  addSameChecks(stalls, observations, limits.check)
  addFlatScreenshots(stalls, observations, limits.screenshot)
  addOldState(stalls, observations, limits.oldState)
  const lastProgressAt = lastProgressIndex(observations)
  const callsWithoutProgress = latest.toolCalls - (observations[lastProgressAt]?.toolCalls ?? 0)
  if (callsWithoutProgress >= limits.window) {
    stalls.push({ kind: 'no-progress-window', count: callsWithoutProgress, evidence: `${callsWithoutProgress} tool calls` })
  }
  return stalls
}

function addRepeated(
  stalls: StallSignal[],
  kind: StallSignal['kind'],
  values: readonly string[],
  threshold: number,
): void {
  const last = values.at(-1)
  if (last === undefined) return
  let count = 0
  for (let index = values.length - 1; index >= 0 && values[index] === last; index -= 1) count += 1
  if (count >= threshold) stalls.push({ kind, count, evidence: last })
}

function addSameChecks(
  stalls: StallSignal[],
  observations: readonly Observation[],
  threshold: number,
): void {
  const checks = observations.flatMap((item) => (item.check === undefined ? [] : [signature(item.check.failing)]))
  const last = checks.at(-1)
  if (last === undefined || last === '[]') return
  let count = 0
  for (let index = checks.length - 1; index >= 0 && checks[index] === last; index -= 1) count += 1
  if (count >= threshold) stalls.push({ kind: 'same-check', count, evidence: last })
}

function addFlatScreenshots(
  stalls: StallSignal[],
  observations: readonly Observation[],
  threshold: number,
): void {
  const shots = observations.flatMap((item) => (item.screenshot === undefined ? [] : [item.screenshot]))
  const last = shots.at(-1)
  if (last === undefined) return
  const sameView = shots.filter((shot) => shot.view === last.view)
  const flat = sameView.slice(-threshold).filter((shot) => shot.difference <= SUPERVISION_SCREENSHOT_FLOOR)
  if (flat.length === threshold) {
    stalls.push({ kind: 'flat-screenshot', count: flat.length, evidence: last.view })
  }
}

function addOldState(
  stalls: StallSignal[],
  observations: readonly Observation[],
  threshold: number,
): void {
  const seen = new Map<string, Set<string>>()
  let previous = new Map<string, string>()
  let count = 0
  let evidence = ''
  for (const observation of observations) {
    const current = new Map<string, string>()
    for (const file of observation.diff) {
      const hashes = seen.get(file.path) ?? new Set<string>()
      if (previous.get(file.path) !== file.hash && hashes.has(file.hash)) {
        count += 1
        evidence = `${file.path}:${file.hash}`
      }
      hashes.add(file.hash)
      seen.set(file.path, hashes)
      current.set(file.path, file.hash)
    }
    previous = current
  }
  if (count >= threshold) stalls.push({ kind: 'old-state', count, evidence })
}

function lastProgressIndex(observations: readonly Observation[]): number {
  let index = 0
  let seenSignals = progressOf(observations.slice(0, 1)).length
  for (let cursor = 1; cursor < observations.length; cursor += 1) {
    const prefix = progressOf(observations.slice(0, cursor + 1))
    if (prefix.length > seenSignals) index = cursor
    seenSignals = prefix.length
  }
  return index
}

function normalizeError(error: string): string {
  return error.replace(/\b\d+\b/g, '<n>').replace(/(?:\/[^\s:]+)+/g, '<path>').replace(/\b\d{2}:\d{2}:\d{2}\b/g, '<time>')
}

function signature(values: readonly string[]): string {
  return JSON.stringify([...values].sort())
}

export type StageDecision =
  | { readonly kind: 'moving' }
  | { readonly kind: 'status-check' }
  | { readonly kind: 'approach-change' }
  | { readonly kind: 'model-step-up'; readonly model: string }
  | { readonly kind: 'task.stuck' }

export type StageInput = {
  readonly level: SupervisionLevel
  readonly stage: 0 | 1 | 2 | 3 | 4
  readonly stuck: boolean
  readonly stepUpsUsed?: number
  /** Ordered model/effort labels supplied by the routing layer. */
  readonly stepUpChain?: readonly string[]
}

/** Pick the next response. A progress reading resets the response to stage 0. */
export function stageOf(input: StageInput): StageDecision {
  if (!input.stuck) return { kind: 'moving' }
  if (input.stage === 0) return { kind: 'status-check' }
  if (input.stage === 1) return { kind: 'approach-change' }
  const allowance = input.level === 'careful' ? 0 : input.level === 'normal' ? 1 : 2
  const used = input.stepUpsUsed ?? 0
  const next = input.stepUpChain?.[used]
  if (input.stage === 2 && used < allowance && next !== undefined) {
    return { kind: 'model-step-up', model: next }
  }
  return { kind: 'task.stuck' }
}

export type BackstopContext = {
  readonly laneAdmissionClosed?: boolean
  readonly runAge?: number
  readonly maxRunLife?: number
  readonly spentSinceProgress?: number
  readonly fiveHourWindowSpend?: number
  readonly prepaid?: boolean
  readonly spent?: number
  readonly rowDollarCeiling?: number
}

export type Backstop =
  | 'lane-admission-closed'
  | 'run-life'
  | 'spend-without-progress'
  | 'prepaid-row-ceiling'

/** Independent runaway checks; callers apply these before progress/stage decisions. */
export function backstopsOf(
  context: BackstopContext,
  level: SupervisionLevel,
): readonly Backstop[] {
  const stops: Backstop[] = []
  if (context.laneAdmissionClosed) stops.push('lane-admission-closed')
  if (
    context.runAge !== undefined &&
    context.maxRunLife !== undefined &&
    context.runAge >= context.maxRunLife
  ) stops.push('run-life')
  const share = SUPERVISION_SPEND_SHARES[level]
  if (
    context.spentSinceProgress !== undefined &&
    context.fiveHourWindowSpend !== undefined &&
    context.spentSinceProgress >= context.fiveHourWindowSpend * share
  ) stops.push('spend-without-progress')
  if (
    context.prepaid &&
    context.spent !== undefined &&
    context.rowDollarCeiling !== undefined &&
    context.spent >= context.rowDollarCeiling
  ) stops.push('prepaid-row-ceiling')
  return stops
}
