import { describe, expect, it } from 'vitest'

import {
  RECORDED_SCREENS,
  SCREEN_CLASSES,
  SCREEN_GAPS,
} from '../../src/adapter-kit/screens/index.js'
import { HARNESS_ADAPTER_NAMES } from '../../src/adapters/harness.js'
import { SCREEN_RULES } from '../../src/screens/index.js'
import { read } from './replay.js'

describe('every recorded screen reads as recorded', () => {
  it.each(RECORDED_SCREENS.map((fixture, i) => [i, fixture.harness, fixture.class, fixture.action] as const))(
    'screen %i: %s %s is answered with %s',
    (index) => {
      const fixture = RECORDED_SCREENS[index]
      if (fixture === undefined) throw new Error('no such screen')
      const { screen, action } = read(fixture)
      expect(screen.class).toBe(fixture.class)
      expect(action.kind).toBe(fixture.action)
      if (action.kind === 'keys' || action.kind === 'resume') expect(action.keys).toEqual(fixture.keys)
      if (action.kind === 'stop') expect(action.screen).toBe(fixture.text)
      if (fixture.retryFace !== undefined) expect(screen.retryFace).toBe(fixture.retryFace)
    },
  )

  it('names its source file, and each source is a file the kit can point at', () => {
    for (const fixture of RECORDED_SCREENS) {
      expect(fixture.sourceFile).toMatch(/^(assistant-core|assistant|planning|positronic)\/\S+\.\S+$/)
      expect(fixture.text.trim()).not.toBe('')
    }
  })
})

describe('the kit holds each harness to every screen class (test D15)', () => {
  it('has a recorded screen or a named gap for each harness and class, never both', () => {
    for (const harness of HARNESS_ADAPTER_NAMES) {
      for (const screenClass of SCREEN_CLASSES) {
        const recorded = RECORDED_SCREENS.some((fixture) => fixture.harness === harness && fixture.class === screenClass)
        const gap = SCREEN_GAPS.some((row) => row.harness === harness && row.class === screenClass)
        expect({ harness, screenClass, recorded, gap }).toSatisfy(
          (cell: { recorded: boolean; gap: boolean }) => cell.recorded !== cell.gap,
        )
      }
    }
  })

  it('has a rule only for a harness that has a recorded screen for it', () => {
    for (const [harness, rules] of Object.entries(SCREEN_RULES)) {
      for (const rule of rules) {
        expect(RECORDED_SCREENS.some((fixture) => fixture.harness === harness && read(fixture).screen.rule === rule.id)).toBe(true)
      }
    }
  })
})
