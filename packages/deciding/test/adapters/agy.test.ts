import { describe, expect, it } from 'vitest'

import { AGY_FIXTURES, AGY_WORKING_SCREEN } from '../../src/adapter-kit/fixtures/agy.js'
import { agyAdapter, isAgyLiveScreen } from '../../src/adapters/agy.js'
import { expectKitPasses, fixturesFor, recordingLauncher, SEPARATE_ROOT } from './kit-helpers.js'

const FIXTURES = fixturesFor('agy', AGY_FIXTURES)
const adapter = (): ReturnType<typeof agyAdapter> => agyAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })

describe('the Antigravity adapter', () => {
  it('passes every recorded Antigravity screen in the kit', async () => {
    await expectKitPasses(FIXTURES, adapter())
    expect(FIXTURES).toHaveLength(5)
  })

  it('reads the working screen of 6 Dec as ready, not unreadable', () => {
    expect(adapter().readiness?.(AGY_WORKING_SCREEN.join('\n'))).toEqual({ kind: 'ready' })
  })

  it('knows its own screen only by the input box and status line at the bottom', () => {
    const footer = AGY_WORKING_SCREEN.slice(-4)
    expect(isAgyLiveScreen(footer.join('\n'))).toBe(true)
    expect(isAgyLiveScreen([...footer.slice(0, 3), 'Hydrogen high · 5h 93% · wk 98%'].join('\n'))).toBe(false)
    expect(isAgyLiveScreen([footer[0], 'Allow this command?', footer[2], footer[3]].join('\n'))).toBe(false)
    expect(isAgyLiveScreen([...footer, 'a row painted under the status line'].join('\n'))).toBe(false)
  })
})
