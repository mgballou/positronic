/**
 * **Codex.** Readiness from its pane, start as assistant-core's `argsFor`
 * gives it (`--approve-for-me`, `-m`), with `CODEX_HOME` for the root.
 *
 * The limit line is Codex's own `usage_limit_exceeded` text, matched as
 * assistant-core's `packages/harness/src/pane-block.ts` matches it.
 */

import type { IntegrationAdapter } from '../integration-adapter.js'
import { declaredModels, startWith, type HarnessAdapterOptions } from './harness.js'
import { readPane, type PaneMarkers } from './pane-screen.js'

/**
 * The apostrophe either way, since a pane may draw it straight. At the start of
 * its line, so a brief or a diff that quotes the words is not a limit.
 */
const CODEX_LIMIT = /^(?:■\s*)?you[’']ve hit your usage limit/i

/**
 * The whole face, date included: Codex prints `try again at 8:39 PM` for a reset
 * today and `try again at Dec 12th, 2026 4:00 AM` for any other day, and a time
 * read without the date it names is the wrong day.
 */
const RETRY_FACE =
  /try\s+again\s+at\s+((?:[a-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(?:\d{4},?\s+)?)?\d{1,2}:\d{2}\s*[ap]m)\b/i

export const CODEX_MARKERS: PaneMarkers = { usageLimit: CODEX_LIMIT, retryFace: RETRY_FACE }

/**
 * Usage is `null`: Codex's windows come from `codex_usage.py`, which the pool
 * reader reads (`codexWeekOf`), not from anything its pane prints.
 */
export const codexAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  discover: declaredModels(options.models),
  start: startWith('codex', 'codex', options, (request) => ({
    args: ['--approve-for-me', ...(request.model.length === 0 ? [] : ['-m', request.model])],
  })),
  readiness: (observation) => readPane(observation, CODEX_MARKERS),
  usage: () => null,
})
