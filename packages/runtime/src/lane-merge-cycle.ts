/**
 * The merge and failure cycle for one lane run.
 */
import { runMergeActions, runRechainActions } from './merge-actions.js'
import type {
  BranchPreparer,
  EffectProgress,
  MergeActionResult,
  MergeCommandRunner,
} from './merge-actions.js'
import { decideMergeRules } from './merge-rules.js'
import type { CheckResult, MergeRuleDecision, MergeRuleInput, RechainedRow, ReviewState } from './merge-rules.js'

/** Write-side standing is required to review or request changes on a pull request. */
const TRUSTED_REVIEWERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
/** Only the repository owner may authorize a merge. */
const OWNER_ASSOCIATION = 'OWNER'

/** A comment with this line, naming the head's full SHA, is a clean review from the repo owner. */
export const REVIEW_MARKER = /^Positronic review: clean ([0-9a-fA-F]{40})\s*$/m

export type Review = {
  readonly author?: { readonly login?: string | undefined } | undefined
  readonly authorAssociation?: string | undefined
  readonly state?: string | undefined
  readonly commit?: { readonly oid?: string | undefined } | undefined
}
export type Comment = {
  readonly authorAssociation?: string | undefined
  readonly body?: string | undefined
}

/**
 * `fresh` only when a repo-owner approval, or a repo-owner review comment,
 * names this head and no trusted reviewer still asks for changes.
 * Non-owner evidence (such as approvals or comments from MEMBER or COLLABORATOR) cannot authorize a merge.
 */
export function reviewStateOf(reviews: readonly Review[], comments: readonly Comment[], headSha: string): ReviewState {
  const latest = new Map<string, Review>()
  for (const review of reviews) {
    if (!TRUSTED_REVIEWERS.has(review.authorAssociation ?? '')) continue
    if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED' && review.state !== 'DISMISSED') continue
    latest.set(review.author?.login ?? '', review)
  }
  const verdicts = [...latest.values()]
  if (verdicts.some((review) => review.state === 'CHANGES_REQUESTED')) return 'absent'

  const cleanShas = [
    ...verdicts
      .filter((review) => review.authorAssociation === OWNER_ASSOCIATION && review.state === 'APPROVED')
      .map((review) => review.commit?.oid ?? ''),
    ...comments
      .filter((comment) => comment.authorAssociation === OWNER_ASSOCIATION)
      .flatMap((comment) => REVIEW_MARKER.exec(comment.body ?? '')?.[1] ?? []),
  ].map((sha) => sha.toLowerCase())

  if (cleanShas.includes(headSha.toLowerCase())) return 'fresh'
  return cleanShas.length > 0 ? 'stale' : 'absent'
}

export interface RepairQueueRow {
  readonly id: string
  readonly branch: string
  readonly baseBranch: string
  /**
   * The stopped rows and the dependencies that replace theirs. The queue writer
   * persists them, so each waits on the repair rather than its old base.
   */
  readonly rechain: readonly RechainedRow[]
}

export interface LaneMergeCycleInput extends MergeRuleInput {
  /** Persist the stops before any command runs, so a stopped row is never picked up again. */
  readonly recordStops: (stoppedRows: readonly string[]) => void | Promise<void>
  readonly queueRepair: (row: RepairQueueRow) => void | Promise<void>
  readonly run: MergeCommandRunner
  /** Rows a previous attempt of this cycle already merged. */
  readonly alreadyCompleted?: readonly string[]
}

export interface LaneMergeCycleResult {
  readonly decision: MergeRuleDecision
  readonly actions: MergeActionResult
}

/** Apply the merge and failure decisions when one lane run completes. */
export async function completeLaneMergeCycle(
  input: LaneMergeCycleInput,
): Promise<LaneMergeCycleResult> {
  const decision = decideMergeRules(input)

  if (decision.stoppedRows.length > 0) await input.recordStops(decision.stoppedRows)

  if (decision.repairSignal) {
    const { failedRowId, baseBranch } = decision.repairSignal
    await input.queueRepair({
      id: `repair-${failedRowId}`,
      branch: `repair/${failedRowId}`,
      baseBranch,
      rechain: decision.rechain,
    })
  }

  const actions = await runMergeActions(decision, input.run, input.alreadyCompleted)
  return { decision, actions }
}

export interface RepairResumeInput {
  readonly repo: string
  /** The repair row's own check, as the queue last recorded it. */
  readonly repairCheck: CheckResult
  /** The re-chain `queueRepair` persisted with the repair row. */
  readonly rechain: readonly RechainedRow[]
  readonly prepareBranch: BranchPreparer
  readonly run: MergeCommandRunner
  /** Rows a previous attempt already resumed. */
  readonly alreadyCompleted?: readonly string[]
}

export type RepairResumeResult =
  | { readonly status: 'repair-pending' | 'repair-failed' }
  | ({ readonly status: 'resumed' } & EffectProgress)

/**
 * Resume the rows stopped behind a repair. While the repair is pending they
 * wait; if it fails they stay stopped. Once it passes, each row's own branch
 * is prepared from its predecessor and given its own stacked PR, in order.
 */
export async function resumeAfterRepair(input: RepairResumeInput): Promise<RepairResumeResult> {
  if (input.repairCheck === 'pending') return { status: 'repair-pending' }
  if (input.repairCheck === 'failed') return { status: 'repair-failed' }

  const progress = await runRechainActions(
    input.repo,
    input.rechain,
    input.prepareBranch,
    input.run,
    input.alreadyCompleted,
  )
  return { status: 'resumed', ...progress }
}
