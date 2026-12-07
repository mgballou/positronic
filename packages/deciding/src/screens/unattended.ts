/**
 * **What the daemon does with a pane that waits for a key, one read at a time.**
 *
 * `actOnScreen` says what a screen asks for. This adds what the last read of
 * the same pane saw, so a row is never stopped on one frame and an answer is
 * never sent twice into a screen it did not clear (spec/day-14.md):
 *
 * - A screen with a known answer gets it on the read that finds it. If the
 *   next read still shows it, the answer did not take, and the row stops.
 * - A trust screen stops the row on the read that finds it: trust is granted
 *   before a start, never at the pane (FM-PM-02).
 * - Any other dialog stops the row when the next read still shows it, as the
 *   old engine raised a menu on its second reading (FM-PM-03).
 * - A usage-limit screen is held, then resumed once the caller says the
 *   reset it waited for has passed (FM-US-05).
 * - Ready, refusal and unknown screens are not this reader's: none of them
 *   waits for a key the table can name, and the rest of the observer reads them.
 */

import { actOnScreen } from './act.js'
import type { ClassifiedScreen, ScreenClass, ScreenContext } from './types.js'

/** What the last read of a pane left behind: the screen it saw and whether it answered it. */
export type PaneMemory = { readonly seen: string; readonly answered: boolean }

export type PaneStep =
  /** Nothing waits for a key here. */
  | { readonly kind: 'none' }
  /** A dialog with no answer, seen once; the next read decides. */
  | { readonly kind: 'wait' }
  | { readonly kind: 'hold'; readonly retryFace: string | null }
  | { readonly kind: 'keys' | 'resume'; readonly keys: readonly string[]; readonly why: string }
  | { readonly kind: 'stop'; readonly reason: string }

const WAITS_FOR_A_KEY: readonly ScreenClass[] = ['dialog', 'update', 'trust']

const seenAs = (screen: ClassifiedScreen): string =>
  [screen.class, screen.rule, screen.asked ?? screen.detail].join('\n')

export const paneStep = (
  screen: ClassifiedScreen,
  context: ScreenContext,
  last: PaneMemory | null,
): { readonly step: PaneStep; readonly memory: PaneMemory | null } => {
  if (screen.class === 'usage-limit') {
    const action = actOnScreen(screen, context)
    const step: PaneStep = action.kind === 'resume'
      ? { kind: 'resume', keys: action.keys, why: 'the reset the pane waited for has passed' }
      : { kind: 'hold', retryFace: screen.retryFace }
    return { step, memory: null }
  }
  if (!WAITS_FOR_A_KEY.includes(screen.class)) return { step: { kind: 'none' }, memory: null }
  const seen = seenAs(screen)
  const again = last?.seen === seen
  const action = actOnScreen(screen, context)
  if (action.kind === 'keys') {
    if (again && last.answered) {
      return {
        step: { kind: 'stop', reason: `${screen.harness} ${screen.rule}: the answer sent on the last read did not clear it` },
        memory: null,
      }
    }
    return { step: { kind: 'keys', keys: action.keys, why: action.why }, memory: { seen, answered: true } }
  }
  if (action.kind === 'stop' && (screen.class === 'trust' || again)) {
    return { step: { kind: 'stop', reason: action.reason }, memory: null }
  }
  return { step: { kind: 'wait' }, memory: { seen, answered: false } }
}
