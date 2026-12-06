import type { CheckedResult, MergeOutcome } from './fan-out.js'

export type VerifyCandidate = {
  readonly id: string
  readonly branch: string
  readonly checkPassed: boolean
  readonly reason?: string
}

export const verifyCandidatesOf = (
  outcome: MergeOutcome,
  branchOf: (result: CheckedResult) => string,
): VerifyCandidate[] => {
  const candidateFor = (result: CheckedResult, checkPassed: boolean, heldReason?: string): VerifyCandidate => {
    const branch = branchOf(result)
    if (branch.length === 0) {
      throw new Error(`Branch name is empty for assignment ${result.assignment.assignmentId}`)
    }

    if (checkPassed) {
      return { id: result.assignment.assignmentId, branch, checkPassed: true }
    }

    const failedCriteria = result.check.criteria
      .filter(({ passed }) => !passed)
      .map(({ name }) => name)
    const reason = failedCriteria.length === 0
      ? heldReason
      : `${heldReason ?? 'result was held'}; failed criteria: ${failedCriteria.join(', ')}`

    return {
      id: result.assignment.assignmentId,
      branch,
      checkPassed: false,
      ...(reason === undefined ? {} : { reason }),
    }
  }

  return [
    ...outcome.verified.map((result) => candidateFor(result, true)),
    ...outcome.held.map(({ result, reason }) => candidateFor(result, false, reason)),
  ]
}
