import { createHash } from 'node:crypto'

import { resolveAutonomy, superviseAutonomy } from '../../deciding/src/autonomy.js'
import type {
  AutonomyContext,
  AutonomySupervisionInput,
  ModelTarget,
  RecoveryState,
} from '../../deciding/src/autonomy.js'
import { progressOf } from '../../deciding/src/supervision.js'
import type { Observation } from '../../deciding/src/supervision.js'
import type { EventDraft } from '../../deciding/src/event.js'
import { forbiddenUseWhy, isFable, providerOf, stepUp } from '../../deciding/src/routing.js'
import { whyModelBlocked } from '../../deciding/src/task-agent.js'
import type { RoutingSelection, RoutingStep, RoutingTable } from '../../deciding/src/routing.js'

/**
 * **Where a routed row stands on its step-up chain.** `selection` is the model
 * and effort the row runs on now, `chain` is the whole chain the row began with
 * (`stepUpsUsed` indexes into it) and `fableEnabled` is the reading of
 * `supervision.fable.enabled`, which fails closed.
 */
export type StepUpRoute = {
  readonly selection: RoutingSelection
  readonly chain: readonly RoutingStep[]
  readonly table: RoutingTable
  readonly fableEnabled: boolean
  /** `taskAgents.blocked`: models no step-up may reach. Absent blocks nothing. */
  readonly blocked?: readonly string[]
}

/**
 * The chain live supervision may offer. It stops at the first link the row may
 * not take, never skipping past it, so the autonomy policy's index into the
 * chain and `stepUp`'s next link stay the same link: a Fable link while
 * `fableEnabled` is false, a family the work kind forbids (a row's override
 * chain is not checked at admission, and `stepUp` would throw on it), a model
 * the person blocked, and, outside `deep`, a link on another provider.
 */
function offeredChain(route: StepUpRoute, deep: boolean): readonly ModelTarget[] {
  const provider = providerOf(route.selection.family)
  const offered: ModelTarget[] = []
  for (const step of route.chain) {
    if (isFable(step.family) && !route.fableEnabled) break
    if (forbiddenUseWhy(route.selection.workKind, route.selection.forbiddenFamilies, step.family) !== null) break
    if (whyModelBlocked(step.family, route.blocked) !== null) break
    if (!deep && providerOf(step.family) !== provider) break
    offered.push({ model: step.family, provider: providerOf(step.family) })
  }
  return offered
}

export type LiveSupervisionInput = Omit<AutonomySupervisionInput, 'context' | 'observations' | 'state' | 'stepUpChain' | 'currentProvider'> & {
  readonly context: AutonomyContext
  readonly observations: readonly Observation[]
  /** Number of progress signals already emitted from this observation window. */
  readonly progressSignalsThrough?: number
  readonly state?: RecoveryState
  readonly stepUpChain?: readonly ModelTarget[]
  readonly currentProvider?: string
  /** The row's routed chain; it replaces `stepUpChain` and `currentProvider`. */
  readonly route?: StepUpRoute
  readonly at: Extract<EventDraft, { kind: 'task.stuck' }>['at']
  readonly origin: Extract<EventDraft, { kind: 'task.stuck' }>['origin']
  readonly causedBy: Extract<EventDraft, { kind: 'task.stuck' }>['causedBy']
  readonly task: Extract<EventDraft, { kind: 'task.stuck' }>['task']
  readonly branch: string
  readonly lastStatus: string | null
}

/** Build one row-local reading from the current harness screen. Repeated reads
 * of the same final line accumulate as one same-action streak; changing screen
 * text remains evidence of movement, regardless of the planned minutes. */
export function liveObservation(
  screen: string,
  previous: Observation | undefined,
  plannedMinutesElapsed: boolean,
  changes?: Pick<Observation, 'diff' | 'commits'>,
): Observation {
  const lines = screen.split('\n').map((line) => line.trim()).filter(Boolean)
  const action = lines.at(-1)
  const previousActions = previous?.actions ?? []
  const sameAction = action !== undefined && previousActions.at(-1) === action
  return {
    toolCalls: (previous?.toolCalls ?? 0) + 1,
    actions: action === undefined ? previousActions : [...(sameAction ? previousActions : []), action],
    errors: [],
    commits: changes?.commits ?? [],
    diff: changes?.diff ?? [],
    outputs: screen.trim() === '' ? [] : [screen.trim()],
    plannedMinutesElapsed,
  }
}

/** Hash the same UTF-16 code units that screen equality compares in JavaScript. */
export function screenDigest(screen: string): string {
  return createHash('sha256').update(screen, 'utf16le').digest().subarray(0, 16).toString('base64url')
}

function outputExcerpt(screen: string): string {
  return screen.slice(Math.max(screen.lastIndexOf('\n') + 1, screen.length - 48))
}

/** Apply the deciding package's live row policy and return the events to append. */
export function superviseLiveRow(input: LiveSupervisionInput) {
  const { route, ...rest } = input
  const deep = resolveAutonomy(input.context) === 'deep'
  const result = superviseAutonomy(route === undefined ? rest : {
    ...rest,
    stepUpChain: offeredChain(route, deep),
    currentProvider: providerOf(route.selection.family),
  })
  let steppedTo: RoutingSelection | undefined
  const cause = { at: input.at, origin: input.origin, causedBy: input.causedBy, task: input.task }
  const progressSignals = progressOf(input.observations)
  const events: EventDraft[] = [
    ...progressSignals.slice(input.progressSignalsThrough ?? 0)
      .map((signal) => ({
        ...cause,
        kind: 'progress.seen' as const,
        signal: signal.kind === 'new-output'
          ? { kind: signal.kind, digest: screenDigest(signal.evidence), excerpt: outputExcerpt(signal.evidence) }
          : signal,
      })),
    ...result.stalls.map((stall) => ({
      ...cause,
      kind: 'stall.seen' as const,
      signal: stall.kind,
      count: stall.count,
      evidence: stall.evidence,
      level: result.level,
    })),
  ]
  const evidence = result.stalls.map((stall) => stall.evidence).join('; ')
  switch (result.decision.kind) {
    case 'backstop':
      if (result.decision.reasons.includes('prepaid-row-ceiling')) {
        events.push({ ...cause, kind: 'task.stuck', evidence: 'prepaid-row-ceiling', branch: input.branch, lastStatus: input.lastStatus })
      }
      break
    case 'status-check':
      events.push({ ...cause, kind: 'task.status_asked', evidence })
      break
    case 'approach-change':
      events.push({ ...cause, kind: 'task.approach_asked', evidence })
      break
    case 'model-step-up':
      if (route === undefined) {
        events.push({
          ...cause,
          kind: 'task.stepped_up',
          fromModel: null,
          fromEffort: null,
          toModel: result.decision.model,
          toEffort: null,
        })
        break
      }
      steppedTo = stepUp(route.selection, route.table, { fableEnabled: route.fableEnabled })
      if (steppedTo.family !== result.decision.model) {
        throw new Error(`step-up chose ${result.decision.model} but the route's next link is ${steppedTo.family}`)
      }
      events.push({
        ...cause,
        kind: 'task.stepped_up',
        fromModel: route.selection.family,
        fromEffort: route.selection.effort,
        toModel: steppedTo.family,
        toEffort: steppedTo.effort,
      })
      break
    case 'task.stuck':
      events.push({ ...cause, kind: 'task.stuck', evidence, branch: input.branch, lastStatus: input.lastStatus })
      break
  }
  return { result, events, progressSignalsThrough: progressSignals.length, route: steppedTo }
}
