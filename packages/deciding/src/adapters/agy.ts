import type { AdapterReadiness, IntegrationAdapter } from '../integration-adapter.js'
import { declaredModels, startWith, type HarnessAdapterOptions } from './harness.js'
import { readPane } from './pane-screen.js'
import { readUnrecorded } from './unrecorded.js'

/**
 * The status line Antigravity paints as its last row, recorded on 6 Dec 2026:
 * `Hydrogen high · 5h 93% · wk 98% · ctx 33%`. The model and effort come first
 * and the context share last; the window shares between them may be absent.
 */
export const AGY_STATUS_LINE = /^\S[^·]*(?: · [^·]+)* · ctx \d{1,3}%$/

/** A full-width rule, as Antigravity draws one above and below its input box. */
const RULE = /^─{8,}$/

/** The input box: an empty or typed-into `>` row between two rules. */
const INPUT = /^>(?:\s.*)?$/

const lastRows = (text: string): readonly string[] => {
  const rows = text.split('\n').map((line) => line.trim())
  while (rows.length > 0 && rows.at(-1) === '') rows.pop()
  return rows.slice(-4)
}

/**
 * A screen is Antigravity's own live one when its last four rows are a rule, the
 * input box, a rule and the status line. Only that screen is read the way the
 * other harnesses are read; any other is still `unreadable`, so a dialog nobody
 * has recorded never reads as safe to type into.
 */
export const isAgyLiveScreen = (text: string): boolean => {
  const [top, input, bottom, status] = lastRows(text)
  return RULE.test(top ?? '') && INPUT.test(input ?? '') && RULE.test(bottom ?? '') && AGY_STATUS_LINE.test(status ?? '')
}

const readUnrecordedAgy = readUnrecorded('agy', { startFailure: /^Error:/ })

const readAgy = (text: string): AdapterReadiness => (isAgyLiveScreen(text) ? readPane(text, {}) : readUnrecordedAgy(text))

/** Antigravity's native model and effort flags, in automatic mode. */
export const agyAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  discover: declaredModels(options.models),
  start: startWith('agy', 'agy', options, (request) => ({
    args: [
      '--mode', 'auto',
      ...(request.model.length === 0 ? [] : ['--model', request.model]),
      ...(request.effort === undefined ? [] : ['--effort', request.effort]),
    ],
  })),
  readiness: readAgy,
  usage: () => null,
})
