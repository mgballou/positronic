import {
  backstopsOf, progressOf, stageOf, stallOf,
  SUPERVISION_SCREENSHOT_FLOOR, SUPERVISION_SPEND_SHARES, SUPERVISION_THRESHOLDS,
} from './supervision.js'
import type { Backstop, BackstopContext, Observation, StageDecision, StageInput, SupervisionLevel } from './supervision.js'
import { briefCheckBeforeStart } from './brief-check.js'
import type { BriefChecker } from './brief-check.js'

export type AutonomyLevel = SupervisionLevel
export type AutonomyContext = {
  readonly row?: AutonomyLevel
  readonly project?: AutonomyLevel
  readonly projectKind?: 'game' | 'code' | 'research'
  readonly namedSurvey?: boolean
  readonly lane?: 'subscription' | 'prepaid' | 'credits'
}

/** Proposal 014 §§2–5. Thresholds mirror a private table, not overrides.
 * The screenshot floor (0.05, inherited from that table) is an implementation
 * choice absent from the spec. All other numeric policy values are specified.
 */
export const AUTONOMY_POLICIES = {
  careful: {
    thresholds: SUPERVISION_THRESHOLDS.careful,
    screenshotFloor: SUPERVISION_SCREENSHOT_FLOOR, spendShare: SUPERVISION_SPEND_SHARES.careful, modelStepUps: 0, followUps: 0,
    freshReview: false, visionLoop: false, minimumEffort: 'routing',
  },
  normal: {
    thresholds: SUPERVISION_THRESHOLDS.normal,
    screenshotFloor: SUPERVISION_SCREENSHOT_FLOOR, spendShare: SUPERVISION_SPEND_SHARES.normal, modelStepUps: 1, followUps: 0,
    freshReview: true, visionLoop: false, minimumEffort: 'routing',
  },
  deep: {
    thresholds: SUPERVISION_THRESHOLDS.deep,
    screenshotFloor: SUPERVISION_SCREENSHOT_FLOOR, spendShare: SUPERVISION_SPEND_SHARES.deep, modelStepUps: 2, followUps: 1,
    freshReview: true, visionLoop: true, minimumEffort: 'high',
  },
} as const

/** Billing safety wins even over an explicit row override (ADR 0031). */
export function resolveAutonomy(context: AutonomyContext): AutonomyLevel {
  if (context.lane === 'prepaid' || context.lane === 'credits') return 'careful'
  return context.row ?? context.project ?? (
    context.projectKind === 'game' || (context.projectKind === 'research' && context.namedSurvey)
      ? 'deep' : 'normal'
  )
}

export type AutonomyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export function effortFor(level: AutonomyLevel, routed: AutonomyEffort): AutonomyEffort {
  return AUTONOMY_POLICIES[level].minimumEffort === 'high' && (routed === 'low' || routed === 'medium')
    ? 'high' : routed
}

export type RecoveryState = {
  readonly stage: StageInput['stage']
  /** Lifetime row total: progress resets the stage, never the model allowance. */
  readonly stepUpsUsed: number
}
export type ModelTarget = { readonly model: string; readonly provider: string }
export type AutonomySupervisionInput = {
  readonly context: AutonomyContext
  /** Fresh window since the last recovery action, with its baseline reading.
   * Reset cumulative action/error arrays at that boundary too, and whenever
   * resetWindow is true (including after measured progress). This module
   * neither stores a transcript cursor nor sends messages or starts agents.
   */
  readonly observations: readonly Observation[]
  readonly state?: RecoveryState
  readonly currentProvider?: string
  /** Ordered routing choices; retain the original chain across step-ups. */
  readonly stepUpChain?: readonly ModelTarget[]
  readonly backstop?: BackstopContext
}
export type AutonomySupervisionDecision = StageDecision | {
  readonly kind: 'backstop'
  readonly reasons: readonly Backstop[]
}

/** Supervise an already-started row. Apply stops before any progress reading.
 * A model-step-up requires the caller to commit and start a fresh context with
 * the original brief, diff, evidence and status answers, as in proposal §3.
 */
export function superviseAutonomy(input: AutonomySupervisionInput) {
  const level = input.backstop?.prepaid === true ? 'careful' : resolveAutonomy(input.context)
  const policy = AUTONOMY_POLICIES[level]
  const state = input.state ?? { stage: 0, stepUpsUsed: 0 }
  const backstop = input.backstop ?? {}
  const prepaid = input.context.lane === 'prepaid' || input.context.lane === 'credits' || backstop.prepaid === true
  const reasons = backstopsOf({ ...backstop, prepaid, laneAdmissionClosed: false }, level)
  if (reasons.length > 0) {
    const decision: AutonomySupervisionDecision = { kind: 'backstop', reasons }
    return { level, policy, decision, stalls: [], state: { ...state, stage: 4 as const }, resetWindow: true }
  }
  const stalls = stallOf(input.observations, level)
  const progressed = input.observations.length > 1 &&
    progressOf(input.observations).length > progressOf(input.observations.slice(0, -1)).length
  if (progressed || stalls.length === 0) {
    const decision: StageDecision = { kind: 'moving' }
    return { level, policy, decision, stalls,
      state: progressed ? { ...state, stage: 0 as const } : state, resetWindow: progressed }
  }
  const chain = (input.stepUpChain ?? []).filter((target) =>
    level === 'deep' || (input.currentProvider !== undefined && target.provider === input.currentProvider),
  )
  // The table currently stops at stage 3. Deep may use its remaining second turn.
  const stage = state.stage === 3 && state.stepUpsUsed < policy.modelStepUps ? 2 : state.stage
  const decision: AutonomySupervisionDecision = stageOf({
    level, stage, stuck: stalls.length > 0, stepUpsUsed: state.stepUpsUsed,
    stepUpChain: chain.map((target) => target.model),
  })
  return { level, policy, decision, stalls, state: nextRecovery(state, decision), resetWindow: decision.kind !== 'moving' }
}

export type CheckedSupervisionInput = {
  readonly brief: string
  readonly checkBrief: BriefChecker
  readonly supervision: AutonomySupervisionInput
}

export type CheckedSupervisionResult =
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'start'; readonly supervision: ReturnType<typeof superviseAutonomy> }

/** Check a row's brief before it starts or enters any supervision stage. */
export function superviseAfterBriefCheck(input: CheckedSupervisionInput): CheckedSupervisionResult {
  const check = briefCheckBeforeStart(input.brief, input.checkBrief)
  if (check.kind === 'refused') return check
  return { kind: 'start', supervision: superviseAutonomy(input.supervision) }
}

function nextRecovery(state: RecoveryState, decision: StageDecision): RecoveryState {
  switch (decision.kind) {
    case 'moving': return { ...state, stage: 0 }
    case 'status-check': return { ...state, stage: 1 }
    case 'approach-change': return { ...state, stage: 2 }
    case 'model-step-up': return { stage: 3, stepUpsUsed: state.stepUpsUsed + 1 }
    case 'task.stuck': return { ...state, stage: 4 }
  }
}

export type Capture = {
  readonly view: string
  readonly id: string
  /** Measured perceptual difference from the previous capture of this view. */
  readonly difference: number
}
export type VisualRound = { readonly rubricPassed: boolean; readonly captures: readonly Capture[] }
export type VisualVerification = {
  readonly revision: string
  readonly rubricBeforeChanges: boolean
  readonly views: readonly string[]
  readonly rounds: readonly VisualRound[]
}
/** Evidence is for the current work revision; an absent/unrun check is false. */
export type VerificationInput = {
  readonly finishLine: string
  readonly checkCommand: string
  readonly currentRevision: string
  readonly checks?: { readonly revision: string; readonly passed: boolean }
  readonly selfCheck?: { readonly revision: string; readonly diffReviewed: boolean; readonly claimsVerified: boolean }
  readonly review?: { readonly revision: string; readonly fresh: boolean; readonly passed: boolean; readonly captures: readonly string[] }
  readonly visual?: VisualVerification
}
export type VerificationDecision =
  | { readonly kind: 'checks' | 'self-check' | 'review' | 'vision' | 'done' }
  | { readonly kind: 'blocked'; readonly reason: 'rubric-not-established' | 'no-fixed-views' | 'vision-stalled' }

/** Failed checks require repair and another self-check; never report done. */
export function verificationOf(level: AutonomyLevel, input: VerificationInput): VerificationDecision {
  if (!input.finishLine.trim() || !input.checkCommand.trim() || !input.currentRevision.trim() ||
    input.checks?.revision !== input.currentRevision || input.checks?.passed !== true) return { kind: 'checks' }
  if (input.selfCheck?.revision !== input.currentRevision || input.selfCheck?.diffReviewed !== true ||
    input.selfCheck?.claimsVerified !== true) return { kind: 'self-check' }
  const policy = AUTONOMY_POLICIES[level]
  if (policy.visionLoop) {
    if (input.visual?.revision !== input.currentRevision) return { kind: 'vision' }
    const pending = visionDecision(input.visual)
    if (pending !== undefined) return pending
  }
  if (policy.freshReview) {
    const review = input.review
    if (review?.revision !== input.currentRevision || review.fresh !== true || !review.passed) return { kind: 'review' }
    const final = input.visual?.rounds.at(-1)?.captures ?? []
    if (policy.visionLoop && final.some((capture) => !review.captures.includes(capture.id))) return { kind: 'review' }
  }
  return { kind: 'done' }
}

function visionDecision(visual: VisualVerification | undefined): VerificationDecision | undefined {
  if (visual === undefined) return { kind: 'vision' }
  if (!visual.rubricBeforeChanges) return { kind: 'blocked', reason: 'rubric-not-established' }
  if (visual.views.length === 0 || visual.views.some((view) => !view.trim()) ||
    new Set(visual.views).size !== visual.views.length) return { kind: 'blocked', reason: 'no-fixed-views' }
  const complete = (round: VisualRound) => visual.views.every((view) =>
    round.captures.filter((capture) => capture.view === view && capture.id.trim() &&
      Number.isFinite(capture.difference) && capture.difference >= 0).length === 1,
  )
  const last = visual.rounds.at(-1)
  if (last === undefined || !complete(last)) return { kind: 'vision' }
  if (last.rubricPassed) return undefined
  const policy = AUTONOMY_POLICIES.deep
  const tail = visual.rounds.slice(-policy.thresholds.screenshot)
  if (tail.length === policy.thresholds.screenshot && tail.every((round) => complete(round) &&
    visual.views.every((view) => round.captures.some((capture) =>
      capture.view === view && capture.difference <= policy.screenshotFloor)))) {
    return { kind: 'blocked', reason: 'vision-stalled' }
  }
  return { kind: 'vision' }
}

export type ContinuationInput = {
  /** True only after verificationOf returned done for the current work. */
  readonly done: boolean
  readonly checksShowImprovement: boolean
  readonly followUp?: {
    readonly id: string
    readonly ownLane: boolean
    readonly planPassed: boolean
    readonly alreadyAdded: number
  }
}
export type ContinuationDecision =
  | { readonly kind: 'continue' | 'finish' }
  | { readonly kind: 'suggest' | 'enqueue-follow-up'; readonly id: string }

export function continuationOf(level: AutonomyLevel, input: ContinuationInput): ContinuationDecision {
  if (!input.done || (level !== 'careful' && input.checksShowImprovement)) return { kind: 'continue' }
  const follow = input.followUp
  if (follow === undefined) return { kind: 'finish' }
  const allowed = AUTONOMY_POLICIES[level].followUps
  if (allowed > 0 && follow.ownLane && follow.planPassed && follow.alreadyAdded < allowed) {
    return { kind: 'enqueue-follow-up', id: follow.id }
  }
  return { kind: 'suggest', id: follow.id }
}

export type RecapInput = {
  readonly outcome: string
  readonly spend: number
  readonly stageReached: StageInput['stage']
  readonly beforeCaptures?: readonly string[]
  readonly afterCaptures?: readonly string[]
  readonly followUp?: string
}

export function recapOf(level: AutonomyLevel, input: RecapInput) {
  const basic = { outcome: input.outcome, spend: input.spend }
  if (level === 'careful') return basic
  const staged = { ...basic, stageReached: input.stageReached }
  if (level === 'normal') return staged
  return { ...staged, beforeCaptures: input.beforeCaptures ?? [], afterCaptures: input.afterCaptures ?? [],
    ...(input.followUp === undefined ? {} : { followUp: input.followUp }) }
}
