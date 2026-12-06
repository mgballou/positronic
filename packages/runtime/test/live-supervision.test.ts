import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { superviseLiveRow } from '../src/index.js'
import { liveObservation } from '../src/supervision.js'
import type { Observation } from '../../deciding/src/supervision.js'
import { SUPERVISION_THRESHOLDS, progressOf, stallOf } from '../../deciding/src/supervision.js'
import { RELEASE_ROUTING_TABLE, selectRoute } from '../../deciding/src/index.js'

type Fixture = { readonly observations: readonly Observation[] }
const fixture = (name: string): readonly Observation[] | Fixture => JSON.parse(readFileSync(
  new URL(`../../deciding/test/fixtures/autonomy/${name}.json`, import.meta.url), 'utf8',
)) as readonly Observation[] | Fixture
const observationsOf = (name: string): readonly Observation[] => {
  const value = fixture(name)
  return 'observations' in value ? value.observations : value
}

const eventContext = {
  at: '2026-10-17T12:00:00.000Z' as never,
  origin: { kind: 'agent', name: 'supervisor' } as never,
  causedBy: null,
  task: 'task-1' as never,
  branch: 'work/task-1',
  lastStatus: null,
}

describe('live row supervision', () => {
  it('keeps a moving pane alive after its planned minutes elapse', () => {
    const first = liveObservation('tool: inspect file', undefined, true)
    const next = liveObservation('tool: update file', first, true)
    const result = superviseLiveRow({
      ...eventContext,
      context: { row: 'normal' },
      observations: [first, next],
    })

    expect(next.plannedMinutesElapsed).toBe(true)
    expect(result.result.decision).toEqual({ kind: 'moving' })
    expect(result.events.some((event) => event.kind === 'task.stuck')).toBe(false)
  })

  it('stages a normal moving row past planned minutes and preserves its prepaid ceiling', () => {
    const window: Observation[] = []
    let progressSignalsThrough = 0
    let moving = superviseLiveRow({
      ...eventContext, context: { row: 'normal' }, observations: window,
    })
    for (const observation of observationsOf('normal-moving')) {
      window.push(observation)
      moving = superviseLiveRow({
        ...eventContext,
        context: { row: 'normal' },
        observations: window,
        progressSignalsThrough,
        backstop: { spent: 5, rowDollarCeiling: 10 },
      })
      progressSignalsThrough = moving.progressSignalsThrough
    }
    expect(moving.result.decision).toEqual({ kind: 'moving' })
    expect(moving.events.some((event) => event.kind === 'progress.seen')).toBe(true)

    const capped = superviseLiveRow({
      ...eventContext,
      context: { row: 'deep', lane: 'prepaid' },
      observations: window,
      backstop: { prepaid: true, spent: 10, rowDollarCeiling: 10 },
    })
    expect(capped.result.decision).toEqual({ kind: 'backstop', reasons: ['prepaid-row-ceiling'] })
    expect(capped.events).toContainEqual(expect.objectContaining({
      kind: 'task.stuck', evidence: 'prepaid-row-ceiling', task: eventContext.task,
    }))
  })

  it('records the staged recovery through task.stuck for a busy loop', () => {
    const window: Observation[] = []
    let result = superviseLiveRow({
      ...eventContext, context: { row: 'normal' }, observations: window,
    })
    for (const observation of observationsOf('normal-stuck')) {
      window.push(observation)
      result = superviseLiveRow({
        ...eventContext,
        context: { row: 'normal' },
        observations: window,
        stepUpChain: [{ model: 'strong', provider: 'anthropic' }],
        currentProvider: 'anthropic',
      })
    }
    const decisions = [result.result.decision.kind]
    const events = result.events.map((event) => event.kind)
    let state = result.result.state
    for (let index = 1; index < 4; index += 1) {
      result = superviseLiveRow({
        ...eventContext,
        context: { row: 'normal' },
        observations: window,
        state,
        stepUpChain: [{ model: 'strong', provider: 'anthropic' }],
        currentProvider: 'anthropic',
      })
      decisions.push(result.result.decision.kind)
      events.push(...result.events.map((event) => event.kind))
      state = result.result.state
    }
    expect(decisions).toEqual(['status-check', 'approach-change', 'model-step-up', 'task.stuck'])
    expect(events).toContain('task.stuck')
    expect(events).toContain('stall.seen')
  })
})

const stalled = (count: number): Observation[] => {
  const window: Observation[] = []
  for (let index = 0; index < count; index += 1) {
    window.push(liveObservation('Still busy: retry the same command', window.at(-1), false))
  }
  return window
}
describe('live row step-up along the routed chain', () => {
  const route = (workKind: string, fableEnabled: boolean) => {
    const selection = selectRoute({ workKind }, RELEASE_ROUTING_TABLE)!
    return { selection, chain: selection.chain, table: RELEASE_ROUTING_TABLE, fableEnabled }
  }
  const run = (level: 'normal' | 'deep', workKind: string, fableEnabled: boolean, reads: number) => {
    const observations = stalled(reads)
    let current = route(workKind, fableEnabled)
    let state: { stage: 0 | 1 | 2 | 3 | 4; stepUpsUsed: number } | undefined
    const decisions: string[] = []
    const stepped: unknown[] = []
    for (let call = 0; call < 5; call += 1) {
      const out = superviseLiveRow({
        ...eventContext, context: { row: level }, observations, ...(state === undefined ? {} : { state }),
        route: current,
      })
      decisions.push(out.result.decision.kind)
      stepped.push(...out.events.filter((event) => event.kind === 'task.stepped_up'))
      state = out.result.state
      if (out.route !== undefined) current = { ...current, selection: out.route }
    }
    return { decisions, stepped, selection: current.selection }
  }

  it('steps a stalled research row from sonnet high to opus high and names both ends', () => {
    const out = run('normal', 'research', false, 5)
    expect(out.decisions.slice(0, 4)).toEqual(['status-check', 'approach-change', 'model-step-up', 'task.stuck'])
    expect(out.stepped).toEqual([expect.objectContaining({
      kind: 'task.stepped_up', task: eventContext.task,
      fromModel: 'sonnet', fromEffort: 'high', toModel: 'opus', toEffort: 'high',
    })])
    expect(out.selection).toMatchObject({ family: 'opus', effort: 'high', source: 'step-up' })
  })

  it('records the effort change when only the effort steps up', () => {
    const out = run('normal', 'open-code', false, 5)
    expect(out.stepped).toEqual([expect.objectContaining({
      fromModel: 'opus', fromEffort: 'high', toModel: 'opus', toEffort: 'xhigh',
    })])
  })

  it('never steps to Fable while supervision.fable.enabled is false, and settles on stuck instead', () => {
    const out = run('deep', 'open-code', false, 6)
    expect(out.decisions).toEqual(['status-check', 'approach-change', 'model-step-up', 'task.stuck', 'task.stuck'])
    expect(out.stepped).toHaveLength(1)
    expect(JSON.stringify(out.stepped)).not.toContain('fable')
  })

  it('steps to Fable on a deep row only when supervision.fable.enabled is true', () => {
    const out = run('deep', 'open-code', true, 6)
    expect(out.stepped).toEqual([
      expect.objectContaining({ fromModel: 'opus', fromEffort: 'high', toModel: 'opus', toEffort: 'xhigh' }),
      expect.objectContaining({ fromModel: 'opus', fromEffort: 'xhigh', toModel: 'fable', toEffort: 'high' }),
    ])
  })

  it('has no step-up for a row without a routed chain', () => {
    const observations = stalled(5)
    let state: { stage: 0 | 1 | 2 | 3 | 4; stepUpsUsed: number } | undefined
    const events: string[] = []
    for (let call = 0; call < 4; call += 1) {
      const out = superviseLiveRow({
        ...eventContext, context: { row: 'normal' }, observations, ...(state === undefined ? {} : { state }),
      })
      events.push(...out.events.map((event) => event.kind))
      state = out.result.state
    }
    expect(events).not.toContain('task.stepped_up')
    expect(events).toContain('task.stuck')
  })
})

describe('live row step-up past a forbidden family', () => {
  it('stops the offered chain at a family the work kind forbids instead of throwing', () => {
    const base = selectRoute({ workKind: 'visual' }, RELEASE_ROUTING_TABLE)!
    const selection = { ...base, family: 'gpt-6.1-sol', chain: [{ family: 'gpt-6-luna', effort: 'high' as const }] }
    const observations = stalled(5)
    let state: { stage: 0 | 1 | 2 | 3 | 4; stepUpsUsed: number } | undefined
    const decisions: string[] = []
    for (let call = 0; call < 4; call += 1) {
      const out = superviseLiveRow({
        ...eventContext, context: { row: 'normal' }, observations, ...(state === undefined ? {} : { state }),
        route: { selection, chain: selection.chain, table: RELEASE_ROUTING_TABLE, fableEnabled: true },
      })
      decisions.push(out.result.decision.kind)
      state = out.result.state
    }
    expect(decisions).toEqual(['status-check', 'approach-change', 'task.stuck', 'task.stuck'])
  })
})

/*
 * The fixture: Claude Code blinks the `⏺` of a tool call still in
 * flight, so every other read sees the line with a space where the bullet was.
 * The agent sat on this notice for four hours while the pane "painted".
 */
const blinking = (bullet: string): string => [
  '  ⎿  Waiting…',
  '',
  `${bullet} Searching for 1 pattern… (ctrl+o to expand)`,
  '',
  '────────────────────────────────────────',
  "  We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  '',
  "  However, this session isn't eligible because your requests go through gateway.example.com, which isn't compatible with this update.",
  '',
  '  Nothing breaks: auto mode keeps working, and its classifier requests are billed as before.',
  '',
  '  Enter to continue · Esc to cancel',
].join('\n')

describe('a blinking tool bullet is not a paint', () => {
  it('lets the no-progress window come due while the bullet blinks', () => {
    const window: Observation[] = []
    const reads = SUPERVISION_THRESHOLDS.normal.window + 10
    for (let read = 0; read < reads; read += 1) {
      window.push(liveObservation(blinking(read % 2 === 0 ? '⏺' : ' '), window.at(-1), false))
    }

    expect(blinking('⏺')).not.toBe(blinking(' '))
    expect(progressOf(window)).toHaveLength(2)
    expect(stallOf(window, 'normal')).toContainEqual(expect.objectContaining({
      kind: 'no-progress-window', count: reads - 2,
    }))
    const result = superviseLiveRow({ ...eventContext, context: { row: 'normal' }, observations: window })
    expect(result.events).toContainEqual(expect.objectContaining({
      kind: 'stall.seen', signal: 'no-progress-window',
    }))
  })
})
