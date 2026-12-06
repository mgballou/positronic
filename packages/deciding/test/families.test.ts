import { describe, expect, it } from 'vitest'

import {
  familyForModelId,
  familyMoved,
  parseModelSelection,
  recordServedModel,
  resolveModelSelection,
} from '../src/families.js'
import { instant } from '../src/primitives.js'

const lane = {
  name: 'claude',
  source: { identity: 'claude-model-list', readAt: instant(90) },
  modelFamilies: [
    {
      family: 'opus',
      models: [
        { id: 'claude-opus-4-8', version: '4.8' },
        { id: 'claude-opus-4-7', version: '4.7' },
      ],
    },
  ],
}

describe('model family selections', () => {
  it('parses family names, family pins, declared full IDs, and auto', () => {
    expect(parseModelSelection('opus')).toEqual({ kind: 'family', family: 'opus' })
    expect(parseModelSelection('opus@4.8')).toEqual({
      kind: 'pin',
      value: 'opus@4.8',
      family: 'opus',
      version: '4.8',
    })
    expect(parseModelSelection('gpt-6.1-sol', ['gpt-6.1-sol'])).toEqual({
      kind: 'pin',
      value: 'gpt-6.1-sol',
      modelId: 'gpt-6.1-sol',
    })
    expect(parseModelSelection('auto')).toEqual({ kind: 'auto' })
  })

  it('resolves an offered family on separate lanes without per-model configuration', () => {
    const codex = {
      name: 'codex',
      source: { identity: 'codex-model-list', readAt: instant(90) },
      modelFamilies: [{ family: 'opus', models: [{ id: 'codex-opus-1', version: '1' }] }],
    }
    expect(resolveModelSelection('opus', lane, instant(100))).toMatchObject({
      kind: 'resolved',
      record: { selection: { kind: 'family', family: 'opus' }, lane: 'claude', resolvedModel: 'claude-opus-4-8' },
    })
    expect(resolveModelSelection('opus', codex, instant(100))).toMatchObject({
      kind: 'resolved',
      record: { lane: 'codex', resolvedModel: 'codex-opus-1' },
    })
  })

  it('resolves an exact family pin only when the lane offers that version', () => {
    expect(resolveModelSelection('opus@4.8', lane, instant(100))).toMatchObject({
      kind: 'resolved',
      record: { resolvedModel: 'claude-opus-4-8' },
    })
    const missing = resolveModelSelection('opus@4.8', {
      ...lane,
      name: 'restricted',
      modelFamilies: [{ family: 'opus', models: [{ id: 'claude-opus-4-7', version: '4.7' }] }],
    }, instant(100))
    expect(missing).toEqual({
      kind: 'stop',
      message: expect.stringContaining('opus@4.8'),
    })
    expect(missing).toMatchObject({ message: expect.stringContaining('restricted') })
  })

  it.each(['gpt-6.1-sol', 'gpt-6-sol'])('stops when full model ID pin %s is no longer offered', (pin) => {
    const missing = resolveModelSelection(pin, {
      name: 'codex',
      source: { identity: 'codex-model-list', readAt: instant(90) },
      modelFamilies: [{ family: 'gpt', models: [{ id: 'gpt-5-codex', version: '5' }] }],
    }, instant(100))

    expect(missing).toEqual({
      kind: 'stop',
      message: `Model pin ${pin} is not offered on lane codex; offered IDs: gpt-5-codex.`,
    })
  })

  it('keeps an undeclared simple name as an unknown family', () => {
    expect(resolveModelSelection('unknown', lane, instant(100))).toEqual({
      kind: 'stop',
      message: 'Model family unknown is not declared on lane claude.',
    })
  })
})

describe('model family resolution routes', () => {
  it('passes auto through only for a lane with a router', () => {
    expect(resolveModelSelection('auto', { ...lane, router: true }, instant(100))).toMatchObject({
      kind: 'resolved',
      record: { resolvedModel: 'auto', route: 'pass-through' },
    })
    expect(resolveModelSelection('auto', lane, instant(100))).toMatchObject({ kind: 'stop' })
  })

  it('maps a full model ID to its explicitly declared family', () => {
    const gpt = {
      name: 'codex',
      source: { identity: 'codex-model-list', readAt: instant(90) },
      modelFamilies: [{ family: 'gpt', models: [{ id: 'gpt-6.1-sol' }] }],
    }
    expect(familyForModelId('gpt-6.1-sol', gpt)).toBe('gpt')
    expect(resolveModelSelection('gpt-6.1-sol', gpt, instant(100))).toMatchObject({
      kind: 'resolved',
      record: { resolvedModel: 'gpt-6.1-sol', selection: { kind: 'pin' } },
    })
  })

  it('reports a family move only when its resolved model changes', () => {
    const previous = resolveModelSelection('opus', lane, instant(100))
    const current = resolveModelSelection('opus', {
      ...lane,
      modelFamilies: [{ family: 'opus', models: [{ id: 'claude-opus-5-0', version: '5.0' }] }],
    }, instant(200))
    if (previous.kind !== 'resolved' || current.kind !== 'resolved') throw new Error('expected records')
    expect(familyMoved(previous.record, current.record)).toEqual({
      family: 'opus',
      from: 'claude-opus-4-8',
      to: 'claude-opus-5-0',
    })
    expect(familyMoved(previous.record, previous.record)).toBeNull()
  })
})

describe('pass-through records and provenance', () => {
  it('reports a pass-through family move from served-model reports', () => {
    const passThrough = { ...lane, route: 'pass-through' as const }
    const previous = resolveModelSelection('opus', passThrough, instant(100))
    const current = resolveModelSelection('opus', passThrough, instant(200))
    if (previous.kind !== 'resolved' || current.kind !== 'resolved') throw new Error('expected records')

    const completedPrevious = recordServedModel(previous.record, 'claude-opus-4-8')
    const completedCurrent = recordServedModel(current.record, 'claude-opus-5-0')

    expect(completedCurrent.harnessModel).toBe('opus')
    expect(familyMoved(completedPrevious, completedCurrent)).toEqual({
      family: 'opus',
      from: 'claude-opus-4-8',
      to: 'claude-opus-5-0',
    })
  })

  it('keeps the concrete served model when resolving a resumed pass-through choice', () => {
    const passThrough = { ...lane, route: 'pass-through' as const }
    const first = resolveModelSelection('opus', passThrough, instant(100))
    if (first.kind !== 'resolved') throw new Error('expected a resolved record')
    const completed = recordServedModel(first.record, 'claude-opus-4-8')

    const resumed = resolveModelSelection('opus', passThrough, instant(200), completed)

    expect(resumed).toMatchObject({
      kind: 'resolved',
      record: {
        selection: { kind: 'family', family: 'opus' },
        harnessModel: 'claude-opus-4-8',
        resolvedModel: 'claude-opus-4-8',
      },
    })
  })

  it('records source identity and read time in the complete resolution record', () => {
    expect(resolveModelSelection('opus', lane, instant(100))).toEqual({
      kind: 'resolved',
      record: {
        selection: { kind: 'family', family: 'opus' },
        lane: 'claude',
        harnessModel: 'claude-opus-4-8',
        resolvedModel: 'claude-opus-4-8',
        route: 'declared',
        source: { identity: 'claude-model-list', readAt: instant(90) },
        at: instant(100),
      },
    })
  })
})
