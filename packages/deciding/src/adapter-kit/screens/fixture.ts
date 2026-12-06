import type { AdapterFixture } from '../fixtures.js'
import type { HarnessAdapterName } from '../../adapters/harness.js'
import type { ScreenAction, ScreenClass, ScreenContext } from '../../screens/types.js'

/** The failure modes a screen guards, by catalog id. */
export type GuardedMode = 'FM-PM-01' | 'FM-PM-02' | 'FM-PM-03' | 'FM-PM-04' | 'FM-US-05'

/**
 * One recorded screen and what the screen reader makes of it. `sourceFile` is
 * the file the text was copied from, and the text is never written from memory.
 */
export type ScreenFixture = {
  readonly harness: HarnessAdapterName
  readonly version: string
  readonly sourceFile: string
  readonly text: string
  readonly class: ScreenClass
  readonly context: ScreenContext
  readonly action: ScreenAction['kind']
  /** The keys a `keys` or `resume` action sends. */
  readonly keys?: readonly string[]
  readonly retryFace?: string | null
  readonly guards: readonly GuardedMode[]
}

/** A screen the kit already records, picked by a line it holds, so its text lives once. */
export const recordedScreen = (
  fixtures: readonly AdapterFixture[],
  needle: string,
): { readonly text: string; readonly sourceFile: string; readonly version: string } => {
  const found = fixtures.filter((fixture) => fixture.input.text.includes(needle))
  const [only] = found
  if (found.length !== 1 || only === undefined) {
    throw new Error(`${String(found.length)} recorded fixtures hold ${JSON.stringify(needle)}`)
  }
  return { text: only.input.text, sourceFile: only.sourceFile, version: only.version }
}

export const NOT_NOW: ScreenContext = { room: false }
export const ROOM: ScreenContext = { room: true }
