import { cleanGitDiagnostic } from './git-diagnostics.js'
import type { MergeRuleDecision, RechainedRow } from './merge-rules.js'

export type MergeCommandRunner = (
  command: string,
  args: readonly string[],
) => void | Promise<void>

/**
 * What a run of effects got through. A refused command ends the run without
 * throwing, so the rows already done are still reported, and a retry that
 * passes `completed` back as `alreadyCompleted` repeats none of them.
 */
export interface EffectProgress {
  /** Rows whose effect succeeded in this call or in an earlier attempt. */
  readonly completed: readonly string[]
  /** The row whose effect was refused, and why; null when every effect ran. */
  readonly refused: null | { readonly id: string; readonly reason: string }
  /** Rows after the refusal, in order, whose effect was never attempted. */
  readonly unattempted: readonly string[]
}

export interface EffectStep {
  readonly id: string
  readonly effect: () => void | Promise<void>
}

/** Run `steps` in order, skipping those already done and stopping at the first refusal. */
export async function runEffects(
  steps: readonly EffectStep[],
  alreadyCompleted: readonly string[] = [],
): Promise<EffectProgress> {
  const done = new Set(alreadyCompleted)
  const completed: string[] = []

  for (const [index, step] of steps.entries()) {
    if (done.has(step.id)) {
      completed.push(step.id)
      continue
    }
    try {
      await step.effect()
    } catch (error) {
      return {
        completed,
        refused: { id: step.id, reason: cleanGitDiagnostic(error instanceof Error ? error.message : String(error)) },
        unattempted: steps.slice(index + 1).map(({ id }) => id),
      }
    }
    completed.push(step.id)
  }

  return { completed, refused: null, unattempted: [] }
}

export interface MergeActionResult extends EffectProgress {
  readonly repairSignal: MergeRuleDecision['repairSignal']
  readonly waitingForReview: readonly string[]
}

/**
 * Run the GitHub CLI merges selected by `decideMergeRules`. Re-chained rows get
 * no PR here: their base is the repair's branch, which does not exist until the
 * repair row runs, so `resumeAfterRepair` opens those PRs once it has passed.
 */
export async function runMergeActions(
  decision: MergeRuleDecision,
  run: MergeCommandRunner,
  alreadyCompleted: readonly string[] = [],
): Promise<MergeActionResult> {
  const merges = decision.rows
    .filter((row) => row.action === 'merge')
    .map((row) => ({
      id: row.id,
      effect: () =>
        run('gh', [
          'pr', 'merge', row.branch, '--repo', decision.repo, '--merge',
          ...(row.headSha === undefined ? [] : ['--match-head-commit', row.headSha]),
        ]),
    }))
  const progress = await runEffects(merges, alreadyCompleted)

  return {
    ...progress,
    repairSignal: decision.repairSignal,
    waitingForReview: decision.rows
      .filter((row) => row.action === 'wait-for-review')
      .map((row) => row.id),
  }
}

/**
 * Bring a re-chained row's own branch up to date with its new base, keeping the
 * row's branch rather than replacing it. It must be safe to repeat, as a merge
 * of a base already merged is.
 */
export type BranchPreparer = (row: RechainedRow) => void | Promise<void>

/** Prepare each re-chained row's branch from its predecessor, then open its own stacked PR. */
export async function runRechainActions(
  repo: string,
  rechain: readonly RechainedRow[],
  prepareBranch: BranchPreparer,
  run: MergeCommandRunner,
  alreadyCompleted: readonly string[] = [],
): Promise<EffectProgress> {
  return runEffects(
    rechain.map((row) => ({
      id: row.id,
      effect: async () => {
        await prepareBranch(row)
        await run('gh', [
          'pr',
          'create',
          '--repo',
          repo,
          '--head',
          row.branch,
          '--base',
          row.prBase,
          '--fill',
        ])
      },
    })),
    alreadyCompleted,
  )
}
