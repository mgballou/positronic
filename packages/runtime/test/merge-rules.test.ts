import { describe, expect, it } from 'vitest'

import { decideMergeRules } from '../src/merge-rules.js'

const repo = 'owner/target'
const passing = { phase: 'row' as const, result: 'passed' as const }
const baselineFailed = { phase: 'baseline' as const, result: 'failed' as const }

describe('merge rules', () => {
  it('applies both configured merge modes', () => {
    const rows = [{ id: 'task-a', branch: 'task-a', after: [], check: passing }]

    expect(decideMergeRules({ repo, merge: { [repo]: 'on-green' }, baseBranch: 'main', rows })
      .rows[0]?.action).toBe('merge')
    expect(decideMergeRules({ repo, merge: { [repo]: 'after-review' }, baseBranch: 'main', rows })
      .rows[0]?.action).toBe('wait-for-review')
  })

  it('does not merge by default', () => {
    const result = decideMergeRules({ repo, baseBranch: 'main', rows: [
      { id: 'task-a', branch: 'task-a', after: [], check: passing },
    ] })

    expect(result.rows[0]?.action).toBe('none')
  })

  it('resolves the setting by target repo', () => {
    const merge = { 'owner/merged': 'on-green', 'owner/reviewed': 'after-review' } as const
    const rows = [{ id: 'task-a', branch: 'task-a', after: [], check: passing }]
    const actionIn = (target: string) =>
      decideMergeRules({ repo: target, merge, baseBranch: 'main', rows }).rows[0]?.action

    expect(actionIn('owner/merged')).toBe('merge')
    expect(actionIn('owner/reviewed')).toBe('wait-for-review')
    expect(actionIn('owner/unnamed')).toBe('none')
  })
})

describe('failure rules', () => {
  it('stops failed rows and all their dependents', () => {
    const result = decideMergeRules({ repo, baseBranch: 'main', rows: [
      { id: 'task-a', branch: 'task-a', after: [], check: { phase: 'row', result: 'failed' } },
      { id: 'task-b', branch: 'task-b', after: ['task-a'], check: { phase: 'row', result: 'pending' } },
      { id: 'task-c', branch: 'task-c', after: ['task-b'], check: { phase: 'row', result: 'passed' } },
      { id: 'task-d', branch: 'task-d', after: [], check: passing },
    ] })

    expect(result.stoppedRows).toEqual(['task-a', 'task-b', 'task-c'])
    expect(result.rows.map(({ id, action }) => [id, action])).toEqual([
      ['task-a', 'stop'], ['task-b', 'stop'], ['task-c', 'stop'], ['task-d', 'none'],
    ])
  })

  it('stops a second failing base and its passing dependent', () => {
    const result = decideMergeRules({ repo, merge: { [repo]: 'on-green' }, baseBranch: 'main', rows: [
      { id: 'task-a', branch: 'task-a', after: [], check: baselineFailed },
      { id: 'task-b', branch: 'task-b', after: [], check: baselineFailed },
      { id: 'task-c', branch: 'task-c', after: ['task-b'], check: passing },
    ] })

    expect(result.stoppedRows).toEqual(['task-a', 'task-b', 'task-c'])
    expect(result.rows.map(({ id, action }) => [id, action])).toEqual([
      ['task-a', 'stop'], ['task-b', 'stop'], ['task-c', 'stop'],
    ])
  })

  it('re-chains every failing base after the one repair of their shared base', () => {
    const result = decideMergeRules({ repo, baseBranch: 'main', rows: [
      { id: 'task-a', branch: 'task-a', after: [], check: baselineFailed },
      { id: 'task-b', branch: 'task-b', after: [], check: baselineFailed },
      { id: 'task-c', branch: 'task-c', after: ['task-b'], check: passing },
    ] })

    expect(result.repairSignal).toEqual({ failedRowId: 'task-a', baseBranch: 'main' })
    expect(result.rechain.map(({ id, after, prBase }) => [id, after, prBase])).toEqual([
      ['task-a', ['repair-task-a'], 'repair/task-a'],
      ['task-b', ['repair-task-a'], 'repair/task-a'],
      ['task-c', ['task-b'], 'task-b'],
    ])
  })

  it('signals repair for checks that fail on the base before a row changes anything', () => {
    const result = decideMergeRules({ repo, baseBranch: 'main', rows: [
      { id: 'task-a', branch: 'task-a', after: [], check: baselineFailed },
      { id: 'task-b', branch: 'task-b', after: ['task-a'], check: { phase: 'row', result: 'pending' } },
    ] })

    expect(result.repairSignal).toEqual({ failedRowId: 'task-a', baseBranch: 'main' })
    expect(result.rechain.map(({ id, after, prBase }) => [id, after, prBase])).toEqual([
      ['task-a', ['repair-task-a'], 'repair/task-a'],
      ['task-b', ['task-a'], 'task-a'],
    ])
  })

  it('gives each re-chained row its own PR stacked on its predecessor', () => {
    const result = decideMergeRules({ repo, baseBranch: 'main', rows: [
      { id: 'task-a', branch: 'task-a', after: [], check: baselineFailed },
      { id: 'task-b', branch: 'task-b', after: ['task-a'], check: { phase: 'row', result: 'pending' } },
      { id: 'task-c', branch: 'task-c', after: ['task-b'], check: { phase: 'row', result: 'pending' } },
    ] })

    expect(result.rechain).toEqual([
      { id: 'task-a', branch: 'task-a', after: ['repair-task-a'], prBase: 'repair/task-a' },
      { id: 'task-b', branch: 'task-b', after: ['task-a'], prBase: 'task-a' },
      { id: 'task-c', branch: 'task-c', after: ['task-b'], prBase: 'task-b' },
    ])
  })
})

describe('merge eligibility gates', () => {
  const afterReview = { [repo]: 'after-review' } as const
  const ready = (overrides: Record<string, unknown> = {}) => ({
    id: 'task-a', branch: 'task-a', after: [], check: passing, review: 'fresh' as const, baseCurrent: true,
    headSha: 'a'.repeat(40), ...overrides,
  })
  const actionOf = (rows: Parameters<typeof decideMergeRules>[0]['rows'], merged: string[] = []) =>
    decideMergeRules({ repo, merge: afterReview, baseBranch: 'main', rows, merged }).rows.map(({ id, action }) => [id, action])

  it('merges an independent row that is green, reviewed at its head, and on the current base', () => {
    const decision = decideMergeRules({ repo, merge: afterReview, baseBranch: 'main', rows: [ready()] })

    expect(decision.rows).toEqual([{ id: 'task-a', branch: 'task-a', action: 'merge', headSha: 'a'.repeat(40) }])
  })

  it('waits for a review that is absent or on an earlier head', () => {
    expect(actionOf([ready({ review: 'absent' })])).toEqual([['task-a', 'wait-for-review']])
    expect(actionOf([ready({ review: 'stale' })])).toEqual([['task-a', 'wait-for-review']])
    expect(actionOf([ready({ review: undefined })])).toEqual([['task-a', 'wait-for-review']])
  })

  it('does not merge a row whose branch is behind its base', () => {
    expect(actionOf([ready({ baseCurrent: false })])).toEqual([['task-a', 'none']])
  })

  it('holds a row until each dependency is merged', () => {
    const rows = [ready(), ready({ id: 'task-b', branch: 'task-b', after: ['task-a'] })]

    expect(actionOf(rows)).toEqual([['task-a', 'merge'], ['task-b', 'none']])
    expect(actionOf([rows[1]!], ['task-a'])).toEqual([['task-b', 'merge']])
    expect(actionOf([rows[1]!], ['task-z'])).toEqual([['task-b', 'none']])
  })

  it('stops a recorded stop and every dependent, even when they are green and reviewed', () => {
    const result = decideMergeRules({ repo, merge: afterReview, baseBranch: 'main', merged: [], rows: [
      ready({ stopped: true }),
      ready({ id: 'task-b', branch: 'task-b', after: ['task-a'] }),
      ready({ id: 'task-c', branch: 'task-c' }),
    ] })

    expect(result.stoppedRows).toEqual(['task-a', 'task-b'])
    expect(result.rows.map(({ id, action }) => [id, action])).toEqual([
      ['task-a', 'stop'], ['task-b', 'stop'], ['task-c', 'merge'],
    ])
  })

  it('lets on-green ignore review but not the base, dependencies, stops or checks', () => {
    const onGreen = (row: ReturnType<typeof ready>) =>
      decideMergeRules({ repo, merge: { [repo]: 'on-green' }, baseBranch: 'main', merged: [], rows: [row] }).rows[0]?.action

    expect(onGreen(ready({ review: 'absent' }))).toBe('merge')
    expect(onGreen(ready({ baseCurrent: false }))).toBe('none')
    expect(onGreen(ready({ after: ['task-z'] }))).toBe('none')
    expect(onGreen(ready({ stopped: true }))).toBe('stop')
    expect(onGreen(ready({ check: { phase: 'row', result: 'pending' } }))).toBe('none')
  })

  it('never merges where no setting names the repository', () => {
    expect(decideMergeRules({ repo: 'owner/other', merge: afterReview, baseBranch: 'main', rows: [ready()] }).rows[0]?.action)
      .toBe('none')
  })

  it('merges only the first eligible row when decided serially', () => {
    const rows = [ready(), ready({ id: 'task-b', branch: 'task-b' })]
    const decide = (serial: boolean) =>
      decideMergeRules({ repo, merge: afterReview, baseBranch: 'main', rows, serial }).rows.map(({ id, action }) => [id, action])

    expect(decide(false)).toEqual([['task-a', 'merge'], ['task-b', 'merge']])
    expect(decide(true)).toEqual([['task-a', 'merge'], ['task-b', 'none']])
  })
})
