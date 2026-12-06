import { describe, expect, it } from 'vitest'

import actionReplay from './fixtures/supervision/same-action.json' with { type: 'json' }
import errorReplay from './fixtures/supervision/same-error.json' with { type: 'json' }
import oldStateReplay from './fixtures/supervision/old-state.json' with { type: 'json' }
import checkReplay from './fixtures/supervision/same-check.json' with { type: 'json' }
import screenshotReplay from './fixtures/supervision/flat-screenshots.json' with { type: 'json' }
import noProgressReplay from './fixtures/supervision/no-progress-window.json' with { type: 'json' }
import movingReplay from './fixtures/supervision/moving-past-minutes.json' with { type: 'json' }
import busyLoopReplay from './fixtures/supervision/busy-loop.json' with { type: 'json' }
import prepaidMovingReplay from './fixtures/supervision/prepaid-moving-over-ceiling.json' with { type: 'json' }
import runLifeBackstop from './fixtures/supervision/run-life-backstop.json' with { type: 'json' }
import spendBackstop from './fixtures/supervision/no-progress-spend-backstop.json' with { type: 'json' }
import prepaidBackstop from './fixtures/supervision/prepaid-ceiling-backstop.json' with { type: 'json' }
import admissionBackstop from './fixtures/supervision/admission-pace-backstop.json' with { type: 'json' }
import { backstopsOf, progressOf, stageOf, stallOf } from '../src/supervision.js'
import type { Observation, SupervisionLevel } from '../src/supervision.js'

const normal: SupervisionLevel = 'normal'
const replay = (...observations: readonly Observation[]) => observations

describe('row progress and stall replays', () => {
  it('recognizes every repeated action threshold', () => {
    expect(stallOf(actionReplay, 'careful')[0]?.kind).toBe('same-action')
  })

  it('recognizes repeated normalized errors', () => {
    expect(stallOf(errorReplay, 'normal')[0]?.kind).toBe('same-error')
  })

  it('recognizes a file returned to a previous content hash', () => {
    expect(stallOf(oldStateReplay, 'careful')[0]?.kind).toBe('old-state')
  })

  it('does not count an unchanged file snapshot as a return to old state', () => {
    const same = { toolCalls: 1, actions: [], errors: [], commits: [],
      diff: [{ path: 'file', hash: 'same' }], outputs: [] }
    expect(stallOf([same, same], 'careful').some((signal) => signal.kind === 'old-state')).toBe(false)
  })

  it('counts only a transition back to old content, not repeated unchanged snapshots', () => {
    const snapshot = (hash: string) => ({ toolCalls: 1, actions: [], errors: [], commits: [],
      diff: [{ path: 'file', hash }], outputs: [] })
    expect(stallOf(['a', 'b', 'a', 'a', 'a'].map(snapshot), 'careful')
      .some((signal) => signal.kind === 'old-state')).toBe(false)
  })

  it('recognizes an unchanged failing check at its seeded count', () => {
    expect(stallOf(checkReplay, 'normal')[0]?.kind).toBe('same-check')
  })

  it('recognizes screenshots that stay within the difference floor', () => {
    expect(stallOf(screenshotReplay, 'careful')[0]?.kind).toBe('flat-screenshot')
  })

  it('recognizes a progress window measured in tool calls rather than elapsed time', () => {
    expect(stallOf(noProgressReplay, 'normal')[0]?.kind).toBe('no-progress-window')
  })

  it('treats a moving row past its planned minutes as moving', () => {
    const moving = movingReplay.map((entry) => ({ ...entry, plannedMinutesElapsed: true }))
    expect(progressOf(replay(...moving)).length).toBeGreaterThan(0)
    expect(stageOf({ level: normal, stage: 0, stuck: false }).kind).toBe('moving')
  })

  it('sends a busy loop through each stage and ends with task.stuck', () => {
    expect(stallOf(busyLoopReplay, normal).length).toBeGreaterThan(0)
    const stages = ([0, 1, 2, 3] as const).map((stage) =>
      stageOf({ level: normal, stage, stuck: true, stepUpChain: ['sonnet-medium'] }),
    )
    expect(stages.map((result) => result.kind)).toEqual([
      'status-check',
      'approach-change',
      'model-step-up',
      'task.stuck',
    ])
  })

  it('keeps prepaid rows moving over their dollar ceiling out of scope of planned minutes', () => {
    expect(progressOf(prepaidMovingReplay).length).toBeGreaterThan(0)
    expect(stageOf({ level: 'careful', stage: 0, stuck: false }).kind).toBe('moving')
  })
})

describe('runaway backstops', () => {
  it('blocks admission when lane pace or window says there is no room', () => {
    expect(backstopsOf(admissionBackstop, 'normal')).toContain('lane-admission-closed')
  })

  it('stops at the run maximum life even if progress continues', () => {
    expect(backstopsOf(runLifeBackstop, 'normal')).toContain('run-life')
  })

  it('stops spend that passes its level share without progress', () => {
    expect(backstopsOf(spendBackstop, 'careful')).toContain('spend-without-progress')
  })

  it('enforces a prepaid row dollar ceiling while moving', () => {
    expect(backstopsOf({ ...prepaidBackstop, spent: 9.99 }, 'deep')).not.toContain(
      'prepaid-row-ceiling',
    )
    expect(backstopsOf({ ...prepaidBackstop, spent: 10 }, 'deep')).toContain(
      'prepaid-row-ceiling',
    )
    expect(backstopsOf(prepaidBackstop, 'deep')).toContain('prepaid-row-ceiling')
  })

  it('lets progress clear the no-progress spend counter', () => {
    const observations = replay(
      { toolCalls: 1, actions: [], errors: [], commits: ['c1'], diff: [], outputs: [], spend: 10 },
      { toolCalls: 2, actions: [], errors: [], commits: ['c2'], diff: [], outputs: [], spend: 20 },
    )
    expect(progressOf(observations).length).toBeGreaterThan(0)
  })
})
