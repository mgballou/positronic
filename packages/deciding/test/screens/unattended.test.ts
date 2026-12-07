import { describe, expect, it } from 'vitest'

import { RECORDED_SCREENS, type ScreenFixture } from '../../src/adapter-kit/screens/index.js'
import { classifyScreen, paneStep, type PaneMemory } from '../../src/screens/index.js'

const recorded = (needle: string): ScreenFixture => {
  const found = RECORDED_SCREENS.find((fixture) => fixture.text.includes(needle))
  if (found === undefined) throw new Error(`no recorded screen holds ${JSON.stringify(needle)}`)
  return found
}

/** Read the same fixture `times` times in a row, as the daemon does once a tick. */
const reads = (fixture: ScreenFixture, times: number, room = false) => {
  let memory: PaneMemory | null = null
  const steps = []
  for (let i = 0; i < times; i += 1) {
    const next = paneStep(classifyScreen(fixture.harness, fixture.text), { room }, memory)
    steps.push(next.step)
    memory = next.memory
  }
  return steps
}

describe('paneStep: a screen that waits for a key, read once a tick', () => {
  it('answers a known dialog on the read that finds it, and stops the row when the answer did not clear it', () => {
    const [first, second] = reads(recorded('Keep current model'), 2)
    expect(first).toEqual({ kind: 'keys', keys: ['down', 'enter'], why: expect.stringContaining('keep the model') })
    expect(second).toMatchObject({ kind: 'stop', reason: expect.stringContaining('did not clear it') })
  })

  it('waits one read on a dialog with no answer, then stops the row', () => {
    const [first, second] = reads(recorded('How should I publish them?'), 2)
    expect(first).toEqual({ kind: 'wait' })
    expect(second).toMatchObject({ kind: 'stop', reason: expect.stringContaining('no known answer') })
  })

  it('stops at a trust prompt on the read that finds it, on both harnesses with one recorded', () => {
    for (const needle of ['Do you trust the files in this folder?', 'Do you trust them?']) {
      expect(reads(recorded(needle), 1)).toEqual([{ kind: 'stop', reason: expect.stringContaining('trust') }])
    }
  })

  it('holds a usage-limit screen until the caller says its reset has passed, then resumes it', () => {
    const menu = recorded('/rate-limit-options')
    expect(reads(menu, 1)).toEqual([{ kind: 'hold', retryFace: 'Sep 29 at 5am' }])
    expect(reads(menu, 1, true)).toEqual([{ kind: 'resume', keys: ['esc'], why: expect.any(String) }])
  })

  it('forgets a dialog once a read shows something else, so a later one starts fresh', () => {
    const ask = recorded('How should I publish them?')
    const ready = recorded('Done. What changed:')
    const first = paneStep(classifyScreen(ask.harness, ask.text), { room: false }, null)
    const between = paneStep(classifyScreen(ready.harness, ready.text), { room: false }, first.memory)
    expect(between).toEqual({ step: { kind: 'none' }, memory: null })
    expect(paneStep(classifyScreen(ask.harness, ask.text), { room: false }, between.memory).step).toEqual({ kind: 'wait' })
  })

  it('leaves ready, refusal and unknown screens to the rest of the observer', () => {
    for (const fixture of RECORDED_SCREENS.filter((candidate) => ['ready', 'refusal', 'unknown'].includes(candidate.class))) {
      expect(reads(fixture, 2)).toEqual([{ kind: 'none' }, { kind: 'none' }])
    }
  })
})
