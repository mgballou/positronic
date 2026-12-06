import { describe, expect, it } from 'vitest'
import carefulMoving from './fixtures/autonomy/careful-moving.json' with { type: 'json' }
import normalMoving from './fixtures/autonomy/normal-moving.json' with { type: 'json' }
import deepMoving from './fixtures/autonomy/deep-moving.json' with { type: 'json' }
import carefulStuck from './fixtures/autonomy/careful-stuck.json' with { type: 'json' }
import normalStuck from './fixtures/autonomy/normal-stuck.json' with { type: 'json' }
import deepStuck from './fixtures/autonomy/deep-stuck.json' with { type: 'json' }
import {
  AUTONOMY_POLICIES, SUPERVISION_THRESHOLDS,
  resolveAutonomy, superviseAutonomy, verificationOf, continuationOf, recapOf, effortFor,
} from '../src/index.js'
import type { AutonomyLevel, RecoveryState, VerificationInput } from '../src/index.js'
import type { Observation } from '../src/supervision.js'

const levels = ['careful', 'normal', 'deep'] as const
const targets = [
  { model: 'next-model', provider: 'one' },
  { model: 'fresh-family', provider: 'two' },
]
const empty: Observation = { toolCalls: 0, actions: [], errors: [], commits: [], diff: [], outputs: [] }
const checked: VerificationInput = {
  finishLine: 'deliver artifact', checkCommand: 'pnpm check', currentRevision: 'rev-1',
  checks: { revision: 'rev-1', passed: true },
  selfCheck: { revision: 'rev-1', diffReviewed: true, claimsVerified: true },
}
const visual = {
  revision: 'rev-1',
  rubricBeforeChanges: true,
  views: ['front', 'side'],
  rounds: [{ rubricPassed: true, captures: [
    { view: 'front', id: 'front-final', difference: 0.4 },
    { view: 'side', id: 'side-final', difference: 0.3 },
  ] }],
}

describe('autonomy resolution', () => {
  it('uses the public supervision thresholds as the single policy source', () => {
    for (const level of levels) {
      expect(AUTONOMY_POLICIES[level].thresholds).toBe(SUPERVISION_THRESHOLDS[level])
    }
  })

  it('resolves row over project over defaults', () => {
    expect(resolveAutonomy({ row: 'careful', project: 'deep' })).toBe('careful')
    expect(resolveAutonomy({ project: 'careful', projectKind: 'game' })).toBe('careful')
    expect(resolveAutonomy({ projectKind: 'game' })).toBe('deep')
    expect(resolveAutonomy({ projectKind: 'research' })).toBe('normal')
    expect(resolveAutonomy({ projectKind: 'code' })).toBe('normal')
    expect(resolveAutonomy({})).toBe('normal')
    expect(resolveAutonomy({ projectKind: 'research', namedSurvey: true })).toBe('deep')
  })

  it.each(['prepaid', 'credits'] as const)('forces careful on a %s lane even with a deep row', (lane) => {
    expect(resolveAutonomy({ row: 'deep', project: 'deep', lane })).toBe('careful')
  })

  it('keeps routing effort except for the deep high-effort floor', () => {
    expect(effortFor('careful', 'low')).toBe('low')
    expect(effortFor('normal', 'medium')).toBe('medium')
    expect(effortFor('deep', 'low')).toBe('high')
    expect(effortFor('deep', 'medium')).toBe('high')
    expect(effortFor('deep', 'xhigh')).toBe('xhigh')
    expect(effortFor('deep', 'max')).toBe('max')
  })
})

describe('long-running autonomy replays', () => {
  const fixtures = [
    { level: 'careful', moving: carefulMoving, stuck: carefulStuck },
    { level: 'normal', moving: normalMoving, stuck: normalStuck },
    { level: 'deep', moving: deepMoving, stuck: deepStuck },
  ] as const

  it.each(fixtures)('$level continues measured progress beyond the plan', ({ level, moving }) => {
    const result = superviseAutonomy({ context: { row: level }, observations: moving })
    expect(result.decision.kind).toBe('moving')
    expect(result.state.stage).toBe(0)
  })

  it.each(fixtures)('$level follows its entire stuck recovery path with fresh windows', ({ level, stuck }) => {
    let state: RecoveryState = { stage: 0, stepUpsUsed: 0 }
    const actual = stuck.expected.map(() => {
      const result = superviseAutonomy({
        context: { row: level }, observations: stuck.observations, state,
        currentProvider: 'one', stepUpChain: targets,
      })
      state = result.state
      expect(result.resetWindow).toBe(true)
      return result.decision.kind
    })
    expect(actual).toEqual(stuck.expected)
  })

  it('resets the recovery stage on progress without replenishing model step-ups', () => {
    const result = superviseAutonomy({ context: { row: 'deep' }, observations: deepMoving,
      state: { stage: 3, stepUpsUsed: 1 } })
    expect(result.state).toEqual({ stage: 0, stepUpsUsed: 1 })
  })

  it('normal cannot switch providers and deep can', () => {
    for (const [level, expected] of [['normal', 'task.stuck'], ['deep', 'model-step-up']] as const) {
      const result = superviseAutonomy({ context: { row: level }, observations: deepStuck.observations,
        state: { stage: 2, stepUpsUsed: 0 }, currentProvider: 'one',
        stepUpChain: [{ model: 'other', provider: 'two' }] })
      expect(result.decision.kind).toBe(expected)
    }
  })

  it('normal fails closed when the current provider is unknown', () => {
    expect(superviseAutonomy({ context: { row: 'normal' }, observations: normalStuck.observations,
      state: { stage: 2, stepUpsUsed: 0 }, stepUpChain: targets }).decision.kind).toBe('task.stuck')
  })
})

describe('fresh recovery windows', () => {
  it('does not replay pre-reset stall evidence in the next recovery window', () => {
    const stalled = superviseAutonomy({ context: { row: 'careful' }, observations: [empty,
      { ...empty, actions: ['run', 'run', 'run'] }] })
    expect(stalled.decision.kind).toBe('status-check')
    expect(stalled.resetWindow).toBe(true)

    const nextWindow = superviseAutonomy({ context: { row: 'careful' }, state: stalled.state,
      observations: [empty, { ...empty, toolCalls: 1, actions: ['run'] }] })
    expect(nextWindow.decision.kind).toBe('moving')
    expect(nextWindow.state).toEqual(stalled.state)
    expect(nextWindow.resetWindow).toBe(false)
  })

  it.each([1, 2, 3] as const)('preserves stage %s through subthreshold sweeps without progress', (stage) => {
    const baseline = { ...empty, commits: ['baseline'] }
    const state = { stage, stepUpsUsed: stage === 3 ? 1 : 0 }
    const waiting = superviseAutonomy({ context: { row: 'deep' }, state,
      observations: [baseline, { ...baseline, toolCalls: 1, actions: ['run'] }] })
    expect(waiting.state).toEqual(state)
    expect(waiting.resetWindow).toBe(false)
    const recovered = superviseAutonomy({ context: { row: 'deep' }, state: waiting.state,
      observations: [baseline, { ...baseline, toolCalls: 5, actions: ['run', 'run', 'run', 'run', 'run'] }],
      currentProvider: 'one', stepUpChain: targets })
    expect(recovered.decision.kind).toBe(stage === 1 ? 'approach-change' : 'model-step-up')
  })

  it('new measured progress resets recovery even with old stall evidence', () => {
    const result = superviseAutonomy({ context: { row: 'deep' }, state: { stage: 2, stepUpsUsed: 0 },
      observations: [empty, { ...deepStuck.observations[1]!, commits: ['new-commit'] }] })
    expect(result.state.stage).toBe(0)
    expect(result.resetWindow).toBe(true)
  })
})

describe('level threshold boundaries', () => {
  const counts = [
    { level: 'careful', action: 3, error: 3, oldState: 2, check: 3, screenshot: 3, window: 40 },
    { level: 'normal', action: 4, error: 3, oldState: 2, check: 4, screenshot: 3, window: 80 },
    { level: 'deep', action: 5, error: 4, oldState: 3, check: 6, screenshot: 4, window: 150 },
  ] as const
  it.each(counts)('$level fires only at its seeded signal counts', (row) => {
    const signals = [
      { kind: 'same-action', count: row.action, make: (n: number) => [{ ...empty, actions: Array<string>(n).fill('run') }] },
      { kind: 'same-error', count: row.error, make: (n: number) => [{ ...empty, errors: Array<string>(n).fill('error') }] },
      { kind: 'same-check', count: row.check, make: (n: number) => Array.from({ length: n }, () => ({ ...empty, check: { passing: 0, failing: ['test'] } })) },
      { kind: 'flat-screenshot', count: row.screenshot, make: (n: number) => Array.from({ length: n }, () => ({ ...empty, screenshot: { view: 'front', difference: 0 } })) },
      { kind: 'old-state', count: row.oldState, make: (n: number) => Array.from({ length: n + 2 }, (_, i) => ({ ...empty, diff: [{ path: 'file', hash: i % 2 === 0 ? 'a' : 'b' }] })) },
      { kind: 'no-progress-window', count: row.window, make: (n: number) => [empty, { ...empty, toolCalls: n }] },
    ]
    for (const signal of signals) {
      const read = (n: number) => superviseAutonomy({ context: { row: row.level }, observations: signal.make(n) }).stalls
      expect(read(signal.count - 1).some((s) => s.kind === signal.kind)).toBe(false)
      expect(read(signal.count).some((s) => s.kind === signal.kind)).toBe(true)
    }
  })
})

describe('runaway precedence', () => {
  it.each(levels)('%s stops at run life even while moving', (level) => {
    const result = superviseAutonomy({ context: { row: level }, observations: deepMoving,
      backstop: { runAge: 15, maxRunLife: 15 } })
    expect(result.decision).toEqual({ kind: 'backstop', reasons: ['run-life'] })
  })

  it.each([{ level: 'careful', limit: 10 }, { level: 'normal', limit: 20 }, { level: 'deep', limit: 35 }] as const)(
    '$level enforces its no-progress spend share', ({ level, limit }) => {
      const run = (spentSinceProgress: number) => superviseAutonomy({ context: { row: level }, observations: [empty],
        backstop: { spentSinceProgress, fiveHourWindowSpend: 100 } }).decision.kind
      expect(run(limit - 0.01)).toBe('moving')
      expect(run(limit)).toBe('backstop')
    },
  )

  it.each(levels)('%s enforces prepaid ceilings before progress or completion', (level) => {
    expect(superviseAutonomy({ context: { row: level, lane: 'credits' }, observations: deepMoving,
      backstop: { spent: 10, rowDollarCeiling: 10 } }).decision).toEqual({ kind: 'backstop', reasons: ['prepaid-row-ceiling'] })
  })

  it('never stops an admitted row because admission has closed', () => {
    expect(superviseAutonomy({ context: {}, observations: normalMoving,
      backstop: { laneAdmissionClosed: true } }).decision.kind).toBe('moving')
  })

  it('a prepaid backstop context also forces the careful policy', () => {
    const result = superviseAutonomy({ context: { row: 'deep' }, observations: [empty],
      backstop: { prepaid: true, spentSinceProgress: 10, fiveHourWindowSpend: 100 } })
    expect(result.level).toBe('careful')
    expect(result.decision.kind).toBe('backstop')
  })
})

describe('verification before done', () => {
  it.each(levels)('%s requires a named finish line, a runnable check and the self-check', (level) => {
    expect(verificationOf(level, { ...checked, finishLine: '' }).kind).toBe('checks')
    expect(verificationOf(level, { ...checked, checkCommand: '' }).kind).toBe('checks')
    expect(verificationOf(level, { ...checked, checks: { revision: 'rev-1', passed: false } }).kind).toBe('checks')
    expect(verificationOf(level, { ...checked, selfCheck: { revision: 'rev-1', diffReviewed: false, claimsVerified: true } }).kind).toBe('self-check')
    expect(verificationOf(level, { ...checked, selfCheck: { revision: 'rev-1', diffReviewed: true, claimsVerified: false } }).kind).toBe('self-check')
  })

  it('rejects verification evidence recorded for a previous work revision', () => {
    expect(verificationOf('careful', { ...checked, currentRevision: 'rev-2' }).kind).toBe('checks')
    expect(verificationOf('careful', { ...checked, currentRevision: 'rev-2',
      checks: { revision: 'rev-2', passed: true } }).kind).toBe('self-check')
    expect(verificationOf('normal', { ...checked, currentRevision: 'rev-2',
      checks: { revision: 'rev-2', passed: true },
      selfCheck: { revision: 'rev-2', diffReviewed: true, claimsVerified: true },
      review: { revision: 'rev-1', fresh: true, passed: true, captures: [] } }).kind).toBe('review')
    expect(verificationOf('deep', { ...checked, currentRevision: 'rev-2',
      checks: { revision: 'rev-2', passed: true },
      selfCheck: { revision: 'rev-2', diffReviewed: true, claimsVerified: true },
      visual: { ...visual, revision: 'rev-1' } }).kind).toBe('vision')
  })

  it('careful completes after checks and self-check; normal needs one fresh passing review', () => {
    expect(verificationOf('careful', checked).kind).toBe('done')
    expect(verificationOf('normal', checked).kind).toBe('review')
    expect(verificationOf('normal', { ...checked, review: { revision: 'rev-1', fresh: false, passed: true, captures: [] } }).kind).toBe('review')
    expect(verificationOf('normal', { ...checked, review: { revision: 'rev-1', fresh: true, passed: false, captures: [] } }).kind).toBe('review')
    expect(verificationOf('normal', { ...checked, review: { revision: 'rev-1', fresh: true, passed: true, captures: [] } }).kind).toBe('done')
  })

  it('deep loops through fixed views and requires review of the final captures', () => {
    expect(verificationOf('deep', checked).kind).toBe('vision')
    expect(verificationOf('deep', { ...checked, visual: { ...visual, rubricBeforeChanges: false } }).kind).toBe('blocked')
    expect(verificationOf('deep', { ...checked, visual: { ...visual, rounds: [] } }).kind).toBe('vision')
    expect(verificationOf('deep', { ...checked, visual,
      review: { revision: 'rev-1', fresh: true, passed: true, captures: ['old-front', 'old-side'] } }).kind).toBe('review')
    expect(verificationOf('deep', { ...checked, visual,
      review: { revision: 'rev-1', fresh: true, passed: true, captures: ['front-final', 'side-final'] } }).kind).toBe('done')
  })

  it('deep continues a failing visual rubric until four fixed-view captures stop differing', () => {
    const flatRound = { rubricPassed: false, captures: [
      { view: 'front', id: 'front', difference: 0.05 }, { view: 'side', id: 'side', difference: 0 },
    ] }
    const run = (n: number) => verificationOf('deep', { ...checked,
      visual: { ...visual, rounds: Array.from({ length: n }, () => flatRound) } })
    expect(run(3).kind).toBe('vision')
    expect(run(4)).toEqual({ kind: 'blocked', reason: 'vision-stalled' })
    expect(verificationOf('deep', { ...checked, visual: { ...visual, views: [] } }).kind).toBe('blocked')
    expect(verificationOf('deep', { ...checked, visual: { ...visual,
      rounds: [{ rubricPassed: true, captures: [flatRound.captures[0]!] }] } }).kind).toBe('vision')
  })
})

describe('continuation and recap', () => {
  it('careful stops at done; normal and deep extend only with measured improvement', () => {
    for (const level of levels) {
      expect(continuationOf(level, { done: true, checksShowImprovement: true }).kind)
        .toBe(level === 'careful' ? 'finish' : 'continue')
      expect(continuationOf(level, { done: true, checksShowImprovement: false }).kind).toBe('finish')
      expect(continuationOf(level, { done: false, checksShowImprovement: false }).kind).toBe('continue')
    }
  })

  it('only deep may add one plan-checked follow-up to its own lane', () => {
    const input = { done: true, checksShowImprovement: false,
      followUp: { id: 'follow', ownLane: true, planPassed: true, alreadyAdded: 0 } }
    expect(continuationOf('careful', input).kind).toBe('suggest')
    expect(continuationOf('normal', input).kind).toBe('suggest')
    expect(continuationOf('deep', input)).toEqual({ kind: 'enqueue-follow-up', id: 'follow' })
    for (const followUp of [
      { ...input.followUp, ownLane: false }, { ...input.followUp, planPassed: false },
      { ...input.followUp, alreadyAdded: 1 },
    ]) expect(continuationOf('deep', { ...input, followUp }).kind).toBe('suggest')
  })

  it.each(levels)('%s exposes the specified recap detail', (level: AutonomyLevel) => {
    const result = recapOf(level, { outcome: 'done', spend: 5, stageReached: 3,
      beforeCaptures: ['before'], afterCaptures: ['after'], followUp: 'follow' })
    expect(result).toEqual(level === 'careful' ? { outcome: 'done', spend: 5 } : level === 'normal'
      ? { outcome: 'done', spend: 5, stageReached: 3 }
      : { outcome: 'done', spend: 5, stageReached: 3, beforeCaptures: ['before'], afterCaptures: ['after'], followUp: 'follow' })
  })
})
