import { describe, expect, it } from 'vitest'

import { AGY_BACKGROUND_SCREEN, AGY_FIXTURES, AGY_GIT_ADD_SCREEN, AGY_IDLE_SCREEN, AGY_WORKING_SCREEN } from '../../src/adapter-kit/fixtures/agy.js'
import { agyAdapter, isAgyLiveScreen } from '../../src/adapters/agy.js'
import { expectKitPasses, fixturesFor, recordingLauncher, SEPARATE_ROOT } from './kit-helpers.js'

const FIXTURES = fixturesFor('agy', AGY_FIXTURES)
const adapter = (): ReturnType<typeof agyAdapter> => agyAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })

describe('the Antigravity adapter', () => {
  it('passes every recorded Antigravity screen in the kit', async () => {
    await expectKitPasses(FIXTURES, adapter())
    expect(FIXTURES).toHaveLength(11)
  })

  it('reads the working screen of 6 Dec as ready, not unreadable', () => {
    expect(adapter().readiness?.(AGY_WORKING_SCREEN.join('\n'))).toEqual({ kind: 'ready' })
  })

  it.each([
    ['idle after a turn', AGY_IDLE_SCREEN],
    ['at a git add step', AGY_GIT_ADD_SCREEN],
  ])('knows a real screen %s as its own', (_, rows) => {
    expect(isAgyLiveScreen(rows.join('\n'))).toBe(true)
  })

  it('knows its own screen only by the input box and status line at the bottom', () => {
    const footer = AGY_WORKING_SCREEN.slice(-4)
    expect(isAgyLiveScreen(footer.join('\n'))).toBe(true)
    expect(isAgyLiveScreen([...footer.slice(0, 3), 'Hydrogen high · 5h 93% · wk 98%'].join('\n'))).toBe(false)
    expect(isAgyLiveScreen([footer[0], 'Allow this command?', footer[2], footer[3]].join('\n'))).toBe(false)
    expect(isAgyLiveScreen([...footer, 'a row painted under the status line'].join('\n'))).toBe(false)
  })

  describe('while a background command runs', () => {
    const rule = AGY_WORKING_SCREEN.at(-4) as string
    const status = AGY_WORKING_SCREEN.at(-1) as string
    const row = (time: string, text = 'pnpm check running'): string => `● [${time}] ${text}`
    const screen = (...rows: readonly string[]): string => ['● Edited 1 file (a.ts)', rule, '>', rule, ...rows, status].join('\n')

    it('knows a real screen with one background command as its own', () => {
      expect(isAgyLiveScreen(AGY_BACKGROUND_SCREEN.join('\n'))).toBe(true)
    })

    // Rebuilt: no screen with two background commands has been captured. The second row repeats the real one.
    it('knows a rebuilt screen with two background commands', () => {
      const two = [...AGY_BACKGROUND_SCREEN.slice(0, -2), ...AGY_BACKGROUND_SCREEN.slice(-3)]
      expect(isAgyLiveScreen(two.join('\n'))).toBe(true)
    })

    it.each([
      ['above the input box', -6],
      ['between the input box and the background row', -4],
    ])('keeps a screen unreadable when the rule %s is missing', (_, at) => {
      const text = AGY_BACKGROUND_SCREEN.toSpliced(at, 1).join('\n')
      expect(isAgyLiveScreen(text)).toBe(false)
      expect(adapter().readiness(text).kind).toBe('unreadable')
    })

    it('skips each background row and the rule under them', () => {
      expect(isAgyLiveScreen(screen(row('20:44:29'), rule))).toBe(true)
      expect(isAgyLiveScreen(screen(row('20:44:29'), row('20:51:02', 'sleep 900 running'), rule))).toBe(true)
    })

    it('still reads text typed into the input box', () => {
      const typed = [rule, '> half a thou', rule, row('20:44:29'), rule, status].join('\n')
      expect(adapter().readiness?.(typed)).toEqual({ kind: 'ready' })
    })

    it('keeps a screen that is not agy’s own unreadable', () => {
      expect(isAgyLiveScreen(screen(row('20:44:29')))).toBe(false)
      expect(isAgyLiveScreen(screen(rule))).toBe(false)
      expect(isAgyLiveScreen(screen('Allow this command?', rule))).toBe(false)
      expect(isAgyLiveScreen(screen('● Running command now', rule))).toBe(false)
      expect(isAgyLiveScreen([rule, row('20:44:29'), rule, status].join('\n'))).toBe(false)
      expect(isAgyLiveScreen([...screen(row('20:44:29'), rule).split('\n'), 'a row under the status line'].join('\n'))).toBe(false)
      expect(adapter().readiness(screen('Allow this command?', rule)).kind).toBe('unreadable')
      expect(adapter().readiness(screen(row('20:44:29'))).kind).toBe('unreadable')
    })
  })
})
