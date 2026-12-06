/**
 * **Readiness for a harness with no recorded pane screen yet** — Cursor,
 * Copilot CLI and OpenCode on 11 October.
 *
 * It recognises only lines somebody recorded: a start that failed, and a
 * refusal the pane carries on past. Anything else is `unreadable`, never
 * `ready`: a dialog nobody has recorded would otherwise read as safe to type
 * into, and Enter confirms whatever it has selected.
 */

import type { AdapterReadiness } from '../integration-adapter.js'
import type { HarnessAdapterName } from './harness.js'

export type RecordedLines = {
  /** The first line a harness prints when it fails before its prompt. */
  readonly startFailure?: RegExp
  /** A refusal the pane prints and carries on past. */
  readonly refusal?: RegExp
}

export const NO_RECORDED_SCREEN = 'no recorded screen for this harness reads this yet'

export const readUnrecorded =
  (harness: HarnessAdapterName, recorded: RecordedLines) =>
  (text: string): AdapterReadiness => {
    if (text.trim() === '') return { kind: 'unreadable', detail: 'the screen was empty' }
    const lines = text.split('\n').map((line) => line.trim())
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i] ?? ''
      if (recorded.refusal?.test(line) === true) return { kind: 'refusal' }
      if (recorded.startFailure?.test(line) === true) {
        return { kind: 'unreadable', detail: `${harness} did not start: ${line}` }
      }
    }
    return { kind: 'unreadable', detail: `${harness}: ${NO_RECORDED_SCREEN}` }
  }
