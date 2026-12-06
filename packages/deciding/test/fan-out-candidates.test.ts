import { describe, expect, it } from 'vitest'

import { verifyCandidatesOf } from '../src/fan-out-candidates.js'
import { gather, mergeable, split } from '../src/fan-out.js'
import { failedValue, itemA, itemB, passingValue, rubric } from './fixtures/fan-out/failed-and-conflicting-results.js'

describe('verifyCandidatesOf', () => {
  it('maps verified results to passing candidates without a reason', () => {
    const [assignment] = split([itemA])
    const checked = gather(assignment!, { assignmentId: itemA.id, paths: itemA.paths, value: passingValue }, rubric)
    const outcome = mergeable([checked])

    expect(verifyCandidatesOf(outcome, () => 'branch-a')).toEqual([
      { id: itemA.id, branch: 'branch-a', checkPassed: true },
    ])
  })

  it('includes each failed criterion in held candidate reasons', () => {
    const [assignment] = split([itemA])
    const checked = gather(assignment!, { assignmentId: itemA.id, paths: itemA.paths, value: failedValue }, [
      ...rubric,
      { name: 'has-title', check: () => false },
    ])
    const outcome = mergeable([checked])

    expect(verifyCandidatesOf(outcome, () => 'branch-a')).toEqual([
      {
        id: itemA.id,
        branch: 'branch-a',
        checkPassed: false,
        reason: 'failed its check: has-summary; failed criteria: has-summary, has-title',
      },
    ])
  })

  it('returns verified candidates before held candidates', () => {
    const [assignmentA, assignmentB] = split([itemA, itemB])
    const failed = gather(assignmentA!, { assignmentId: itemA.id, paths: itemA.paths, value: failedValue }, rubric)
    const passed = gather(assignmentB!, { assignmentId: itemB.id, paths: itemB.paths, value: passingValue }, rubric)
    const outcome = mergeable([failed, passed])

    expect(verifyCandidatesOf(outcome, ({ assignment }) => 'branch-' + assignment.itemId)).toEqual([
      { id: itemB.id, branch: 'branch-' + itemB.id, checkPassed: true },
      {
        id: itemA.id,
        branch: 'branch-' + itemA.id,
        checkPassed: false,
        reason: 'failed its check: has-summary; failed criteria: has-summary',
      },
    ])
  })

  it('maps an empty outcome to an empty list', () => {
    expect(verifyCandidatesOf({ verified: [], held: [] }, () => 'unused')).toEqual([])
  })

  it('throws with the assignment id when a branch name is empty', () => {
    const [assignment] = split([itemA])
    const checked = gather(assignment!, { assignmentId: itemA.id, paths: itemA.paths, value: passingValue }, rubric)

    expect(() => verifyCandidatesOf(mergeable([checked]), () => '')).toThrow(/branch.*summarize-a/i)
  })
})
