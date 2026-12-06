export type WorkItem<T = unknown> = {
  readonly id: string
  readonly paths: readonly string[]
  readonly input: T
}

export type Assignment<T = unknown> = {
  readonly assignmentId: string
  readonly itemId: string
  readonly input: T
  readonly paths: readonly string[]
}

export type WorkResult<T = unknown> = {
  readonly assignmentId: string
  readonly paths: readonly string[]
  readonly value: T
  /** The git branch that holds this result's work, carried from dispatch to the merge. */
  readonly branch?: string
}

export type RubricCriterion<T = unknown> = {
  readonly name: string
  readonly check: (result: WorkResult<T>) => boolean
}

export type RecordedCriterion = {
  readonly name: string
  readonly passed: boolean
}

export type CheckedResult<T = unknown> = {
  readonly assignment: Assignment<unknown>
  readonly result: WorkResult<T>
  readonly check: {
    readonly passed: boolean
    readonly criteria: readonly RecordedCriterion[]
  }
}

export type MergeOutcome<T = unknown> = {
  readonly verified: readonly CheckedResult<T>[]
  readonly held: readonly {
    readonly result: CheckedResult<T>
    readonly reason: string
  }[]
}

const isWorkPath = (path: string): boolean =>
  path.length > 0 &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')

const canonicalPath = (path: string): string => {
  if (!isWorkPath(path)) {
    throw new Error(`Invalid work path: ${path}`)
  }
  return path
}

const pathsOverlap = (left: string, right: string): boolean =>
  left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)

const overlapPath = (left: string, right: string): string =>
  left.length <= right.length ? left : right

const pathIsWithin = (path: string, allowed: string): boolean =>
  path === allowed || path.startsWith(`${allowed}/`)

export const split = <T>(items: readonly WorkItem<T>[]): Assignment<T>[] => {
  const ids = new Set<string>()
  const assignments: Assignment<T>[] = []
  const claimedPaths: { readonly itemId: string; readonly path: string }[] = []

  for (const item of items) {
    if (item.id.length === 0 || ids.has(item.id)) {
      throw new Error(`Work item ids must be nonempty and unique: ${item.id}`)
    }
    ids.add(item.id)

    const paths = [...new Set(item.paths.map(canonicalPath))]
    if (paths.length === 0) {
      throw new Error(`Work item ${item.id} must declare at least one path`)
    }

    for (const path of paths) {
      const conflict = claimedPaths.find((claimed) => pathsOverlap(path, claimed.path))
      if (conflict !== undefined) {
        throw new Error(
          `Work items ${conflict.itemId} and ${item.id} are not independent: paths overlap at ${overlapPath(path, conflict.path)}`,
        )
      }
      claimedPaths.push({ itemId: item.id, path })
    }

    assignments.push({
      assignmentId: item.id,
      itemId: item.id,
      input: item.input,
      paths,
    })
  }

  return assignments
}

export const gather = <T>(
  assignment: Assignment<unknown>,
  result: WorkResult<T>,
  rubric: readonly RubricCriterion<T>[],
): CheckedResult<T> => {
  if (rubric.length === 0) {
    throw new Error('A rubric must include at least one criterion')
  }

  const criteria: RecordedCriterion[] = [
    {
      name: 'assignment-id-matches',
      passed: result.assignmentId === assignment.assignmentId,
    },
    {
      name: 'paths-within-assignment',
      // A result names at least one path, and an invalid path fails here rather than throwing,
      // so one stray result is held without losing the rest of the batch.
      passed:
        result.paths.length > 0 &&
        result.paths.every(
          (path) => isWorkPath(path) && assignment.paths.some((allowed) => pathIsWithin(path, allowed)),
        ),
    },
    ...rubric.map(({ name, check }) => ({ name, passed: check(result) })),
  ]

  return {
    assignment,
    result,
    check: {
      passed: criteria.every(({ passed }) => passed),
      criteria,
    },
  }
}

export const mergeable = <T>(results: readonly CheckedResult<T>[]): MergeOutcome<T> => {
  const verified: CheckedResult<T>[] = []
  const held: { result: CheckedResult<T>; reason: string }[] = []

  for (const result of results) {
    const conflict = verified
      .flatMap((accepted) => accepted.result.paths.map((path) => ({ accepted, path })))
      .map(({ accepted, path }) => ({
        accepted,
        path,
        overlap: result.result.paths.find((candidate) => pathsOverlap(candidate, path)),
      }))
      .find(({ overlap }) => overlap !== undefined)

    if (conflict !== undefined && conflict.overlap !== undefined) {
      held.push({
        result,
        reason: `conflicts with ${conflict.accepted.assignment.itemId} on ${overlapPath(conflict.overlap, conflict.path)}`,
      })
      continue
    }

    if (!result.check.passed) {
      const failed = result.check.criteria.find((criterion) => !criterion.passed)
      held.push({
        result,
        reason: `failed its check: ${failed?.name ?? 'recorded check'}`,
      })
      continue
    }

    verified.push(result)
  }

  return { verified, held }
}

export const runFanOut = async <TInput, TResult>(
  items: readonly WorkItem<TInput>[],
  rubric: readonly RubricCriterion<TResult>[],
  run: (assignment: Assignment<TInput>) => Promise<WorkResult<TResult>> | WorkResult<TResult>,
): Promise<MergeOutcome<TResult>> => {
  const assignments = split(items)
  const checkedResults = await Promise.all(
    assignments.map(async (assignment) => gather(assignment, await run(assignment), rubric)),
  )

  return mergeable(checkedResults)
}
