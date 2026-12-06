/** The repository's configured policy for engine-managed merges. */
export type MergeSetting = 'on-green' | 'after-review'

/**
 * Settings keyed by the target repository's GitHub `owner/name`, as the
 * config's `merge` block declares them. A repository absent from it is never
 * merged by the engine.
 */
export type MergeSettings = Readonly<Partial<Record<string, MergeSetting>>>

export type CheckResult = 'pending' | 'passed' | 'failed'

/** `baseline` means the check ran on the row's base before its first commit. */
export interface RowCheck {
  readonly phase: 'baseline' | 'row'
  readonly result: CheckResult
}

export interface MergeRuleInput {
  /** The repository every row targets, as GitHub's `owner/name`. */
  readonly repo: string
  /** An absent block, or a block that does not name `repo`, deliberately means that the engine does not merge. */
  readonly merge?: MergeSettings
  readonly baseBranch: string
  readonly rows: readonly MergeRuleQueueRow[]
  /**
   * Rows already merged into `baseBranch`, whether this engine merged them or
   * not. A row waits until every row it names in `after` is on this list.
   */
  readonly merged?: readonly string[]
  /**
   * Merge at most one row per decision. A merge moves the base, so every other
   * row's check and base reading is out of date the moment it lands; the rest
   * wait for the next reading.
   */
  readonly serial?: boolean
}

/** A reviewer's verdict on the row's current head: none, one on an earlier head, or one on this head. */
export type ReviewState = 'absent' | 'stale' | 'fresh'

export interface MergeRuleQueueRow {
  readonly id: string
  readonly branch: string
  readonly after: readonly string[]
  readonly check: RowCheck
  /** Absent reads as `absent`: `after-review` never merges a row nobody reviewed. */
  readonly review?: ReviewState
  /** False means the branch is behind its base. Absent reads as current, for callers with no base to compare. */
  readonly baseCurrent?: boolean
  /** A stop an earlier cycle recorded. The row and its dependents never merge. */
  readonly stopped?: boolean
  /** The head the check and review were read at; the merge names it, so a later push cancels the merge. */
  readonly headSha?: string
}

export type MergeAction = 'merge' | 'wait-for-review' | 'none' | 'stop'

export interface RechainedRow {
  readonly id: string
  readonly branch: string
  readonly after: readonly string[]
  readonly prBase: string
}

export interface MergeRuleDecision {
  readonly repo: string
  readonly rows: readonly {
    readonly id: string
    readonly branch: string
    readonly action: MergeAction
    /** The head a `merge` was decided at. */
    readonly headSha?: string
  }[]
  readonly stoppedRows: readonly string[]
  readonly repairSignal: null | { readonly failedRowId: string; readonly baseBranch: string }
  readonly rechain: readonly RechainedRow[]
}

/** The setting `repo` resolves to; `undefined` means the engine does not merge there. */
export function mergeSettingFor(
  merge: MergeSettings | undefined,
  repo: string,
): MergeSetting | undefined {
  return merge?.[repo]
}

/** Every row reachable from `seeds` through `after`, the seeds included. */
function withDependents(
  rows: readonly MergeRuleQueueRow[],
  seeds: Iterable<string>,
): Set<string> {
  const reached = new Set(seeds)
  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) {
      if (!reached.has(row.id) && row.after.some((dependency) => reached.has(dependency))) {
        reached.add(row.id)
        changed = true
      }
    }
  }
  return reached
}

/**
 * Decide merge, stop, and repair behavior without performing git or GitHub I/O.
 * Rows are expected in queue order, with dependencies named by `after` ids.
 *
 * Every failed row stops with its dependents, whichever phase failed. Rows whose
 * baseline failed all ran on `baseBranch`, so one repair row serves them: each
 * such row is re-chained after the repair, and its dependents stack behind it.
 */
export function decideMergeRules(input: MergeRuleInput): MergeRuleDecision {
  const mergeSetting = mergeSettingFor(input.merge, input.repo)
  const baselineFailures = input.rows.filter(
    (row) => row.check.phase === 'baseline' && row.check.result === 'failed',
  )
  const blocked = withDependents(
    input.rows,
    input.rows
      .filter((row) => row.check.result === 'failed' || row.stopped === true)
      .map((row) => row.id),
  )
  const merged = new Set(input.merged ?? [])

  const actions = input.rows.map((row) => {
    const hold = (action: 'none' | 'stop') => ({ id: row.id, branch: row.branch, action })
    if (blocked.has(row.id)) return hold('stop')
    if (row.check.phase !== 'row' || row.check.result !== 'passed') return hold('none')
    if (!row.after.every((dependency) => merged.has(dependency))) return hold('none')
    if (row.baseCurrent === false) return hold('none')
    const head = row.headSha === undefined ? {} : { headSha: row.headSha }
    if (mergeSetting === 'on-green') {
      return { id: row.id, branch: row.branch, action: 'merge' as const, ...head }
    }
    if (mergeSetting === 'after-review') {
      return row.review === 'fresh'
        ? { id: row.id, branch: row.branch, action: 'merge' as const, ...head }
        : { id: row.id, branch: row.branch, action: 'wait-for-review' as const }
    }
    return hold('none')
  })

  if (input.serial === true) {
    const first = actions.findIndex((action) => action.action === 'merge')
    for (const [index, action] of actions.entries()) {
      if (index > first && action.action === 'merge') actions[index] = { id: action.id, branch: action.branch, action: 'none' }
    }
  }

  const firstFailure = baselineFailures[0]
  const rechain: RechainedRow[] = []
  if (firstFailure) {
    const repair = { id: `repair-${firstFailure.id}`, branch: `repair/${firstFailure.id}` }
    const chained = new Set<string>()
    for (const failure of baselineFailures) {
      const members = withDependents(input.rows, [failure.id])
      let predecessor = repair
      for (const row of input.rows) {
        if (!members.has(row.id) || chained.has(row.id)) continue
        chained.add(row.id)
        rechain.push({
          id: row.id,
          branch: row.branch,
          after: [predecessor.id],
          prBase: predecessor.branch,
        })
        predecessor = row
      }
    }
  }

  return {
    repo: input.repo,
    rows: actions,
    stoppedRows: input.rows.filter((row) => blocked.has(row.id)).map((row) => row.id),
    repairSignal: firstFailure
      ? { failedRowId: firstFailure.id, baseBranch: input.baseBranch }
      : null,
    rechain,
  }
}
