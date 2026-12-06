import type { Assignment, MergeOutcome, RubricCriterion, WorkItem, WorkResult } from '@positronic/deciding'
import { gather, mergeable, split } from '@positronic/deciding'
import type { WorkRecord } from '@positronic/records'
import { admitWorkRecord, type IntegrationLanePool } from './work-pool.js'

export type FanOutRecordContext = Pick<
  WorkRecord,
  'repo' | 'harness' | 'integrationLane' | 'model' | 'createdAt'
> & Partial<Pick<WorkRecord, 'budgetMinutes' | 'budgetDollars'>>

export type FanOutHarnessAdapter<TInput, TResult> = {
  readonly run: (
    record: WorkRecord,
    assignment: Assignment<TInput>,
  ) => Promise<WorkResult<TResult>> | WorkResult<TResult>
}

export type FanOutDispatchOptions<TInput, TResult> = {
  readonly items: readonly WorkItem<TInput>[]
  readonly rubric: readonly RubricCriterion<TResult>[]
  readonly pool: IntegrationLanePool
  readonly record: FanOutRecordContext
  readonly adapter: FanOutHarnessAdapter<TInput, TResult>
}

export type FanOutDispatchResult<TResult> = {
  readonly pool: IntegrationLanePool
  readonly outcome: MergeOutcome<TResult>
}

/** Admit each bounded assignment as its own work record, dispatch it, and record its checks. */
export const dispatchFanOut = async <TInput, TResult>(
  options: FanOutDispatchOptions<TInput, TResult>,
): Promise<FanOutDispatchResult<TResult>> => {
  let pool = options.pool
  const admitted: { readonly assignment: Assignment<TInput>; readonly record: WorkRecord }[] = []

  for (const assignment of split(options.items)) {
    const record: WorkRecord = {
      ...options.record,
      id: `fan-out-${assignment.assignmentId}`,
      origin: 'run',
      brief: `Fan-out assignment ${assignment.assignmentId}`,
      returnAddress: null,
      state: 'queued',
      cost: { dollars: null, tokens: null },
      sentinel: null,
    }
    const admission = admitWorkRecord(pool, record)
    if (admission.kind === 'refused') {
      throw new Error(`Fan-out assignment ${assignment.assignmentId} was refused: ${admission.reason}`)
    }
    pool = admission.pool
    admitted.push({ assignment, record })
  }

  const checked = await Promise.all(admitted.map(async ({ assignment, record }) =>
    gather(assignment, await options.adapter.run(record, assignment), options.rubric),
  ))

  return { pool, outcome: mergeable(checked) }
}
