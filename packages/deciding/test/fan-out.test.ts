import { describe, expect, it } from 'vitest'

import { gather, mergeable, split } from '../src/fan-out.js'
import { passedResult, rubric as checkRubric } from './fixtures/fan-out/checked-results.js'
import {
  conflictingValue,
  failedValue,
  itemA,
  itemB,
  itemC,
  passingValue,
  rubric as outcomeRubric,
} from './fixtures/fan-out/failed-and-conflicting-results.js'
import { emptyItems } from './fixtures/fan-out/empty-items.js'
import { independentItems } from './fixtures/fan-out/independent-items.js'
import { overlappingItems } from './fixtures/fan-out/overlapping-items.js'

describe('split', () => {
  it('splits independent items into bounded assignments', () => {
    const assignments = split(independentItems)

    expect(assignments).toHaveLength(3)
    expect(assignments.map(({ paths }) => paths)).toEqual([
      ['docs/a.md'],
      ['docs/b.md'],
      ['docs/c.md'],
    ])
  })

  it('refuses items with overlapping paths as not independent', () => {
    expect(() => split(overlappingItems)).toThrow(/not independent/i)
  })
})

describe('gather', () => {
  it('records the rubric check on every result', () => {
    const [assignment] = split(independentItems)
    const checked = gather(assignment!, passedResult, checkRubric)

    expect(checked.check).toEqual({
      passed: true,
      criteria: [
        { name: 'assignment-id-matches', passed: true },
        { name: 'paths-within-assignment', passed: true },
        { name: 'has-summary', passed: true },
      ],
    })
  })

  it('fails the path criterion for an invalid path instead of throwing', () => {
    const [assignment] = split(independentItems)

    for (const paths of [['../docs/a.md'], ['/docs/a.md'], ['docs//a.md'], ['']]) {
      const checked = gather(assignment!, { ...passedResult, paths }, checkRubric)

      expect(checked.check.passed).toBe(false)
      expect(checked.check.criteria).toContainEqual({ name: 'paths-within-assignment', passed: false })
    }
  })

  it('fails the path criterion for a result that names no paths', () => {
    const [assignment] = split(independentItems)
    const checked = gather(assignment!, { ...passedResult, paths: [] }, checkRubric)

    expect(checked.check.criteria).toContainEqual({ name: 'paths-within-assignment', passed: false })
    expect(mergeable([checked]).held).toEqual([
      { result: checked, reason: 'failed its check: paths-within-assignment' },
    ])
  })
})

describe('mergeable', () => {
  it('holds failed and path-conflicting results out of the merge', () => {
    const [assignmentA, assignmentB, assignmentC] = split([itemA, itemB, itemC])
    const passed = gather(assignmentA!, { assignmentId: itemA.id, paths: itemA.paths, value: passingValue }, outcomeRubric)
    const failed = gather(assignmentB!, { assignmentId: itemB.id, paths: itemB.paths, value: failedValue }, outcomeRubric)
    const conflicts = gather(
      assignmentC!,
      { assignmentId: itemC.id, paths: itemA.paths, value: conflictingValue },
      outcomeRubric,
    )

    const outcome = mergeable([passed, failed, conflicts])

    expect(outcome.verified).toEqual([passed])
    expect(outcome.held).toEqual([
      { result: failed, reason: 'failed its check: has-summary' },
      { result: conflicts, reason: 'conflicts with summarize-a on docs/a.md' },
    ])
  })

  it('merges nothing for an empty fan-out', () => {
    expect(split(emptyItems)).toEqual([])
    expect(mergeable([])).toEqual({ verified: [], held: [] })
  })
})
