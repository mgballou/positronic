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

/**
 * A background command's row, drawn between the input box and the status line
 * while it runs: `● [20:44:29] <command> running`. The clock stamp marks it; the
 * command's own words and where agy cuts them off are not relied on.
 */
const BACKGROUND_ROW = /^[●○] \[\d{1,2}:\d{2}:\d{2}\] \S/u

const trimmedRows = (text: string): readonly string[] => {
  const rows = text.split('\n').map((line) => line.trim())
  while (rows.length > 0 && rows.at(-1) === '') rows.pop()
  return rows
}

/**
 * A screen is Antigravity's own live one when it ends in a rule, the input box,
 * a rule and the status line. While a background command runs, its row and a
 * second rule sit between the box and the status line; those are skipped, so the
 * box's own rule and the box are still required above them.
 */
const hasAgyFooter = (text: string): boolean => {
  const rows = trimmedRows(text)
  let at = rows.length - 1
  if (!AGY_STATUS_LINE.test(rows[at] ?? '')) return false
  at -= 1
  if (!RULE.test(rows[at] ?? '')) return false
  at -= 1
  let background = 0
  while (BACKGROUND_ROW.test(rows[at] ?? '')) {
    background += 1
    at -= 1
  }
  if (background > 0) {
    if (!RULE.test(rows[at] ?? '')) return false
    at -= 1
  }
  return INPUT.test(rows[at] ?? '') && RULE.test(rows[at - 1] ?? '')
}

/** A live dialog can leave an intact input box and footer underneath it. */
export const isAgyLiveScreen = (text: string): boolean =>
  hasAgyFooter(text) && readPane(text, {}).kind === 'ready'

const readUnrecordedAgy = readUnrecorded('agy', { startFailure: /^Error:/ })

const readAgy = (text: string): AdapterReadiness => (isAgyLiveScreen(text) ? { kind: 'ready' } : readUnrecordedAgy(text))

/** Auto mode is a session flag shared by task and chat launches. */
export const AGY_MODE_ARGS = ['--mode', 'auto'] as const

/** Antigravity's native model and effort flags, in automatic mode. */
export const agyAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  discover: declaredModels(options.models),
  start: startWith('agy', 'agy', options, (request) => ({
    args: [
      ...AGY_MODE_ARGS,
      ...(request.model.length === 0 ? [] : ['--model', request.model]),
      ...(request.effort === undefined ? [] : ['--effort', request.effort]),
    ],
  })),
  readiness: readAgy,
  usage: () => null,
})
