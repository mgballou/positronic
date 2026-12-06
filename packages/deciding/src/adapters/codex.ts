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

/** The apostrophe either way, since a pane may draw it straight. */
const CODEX_LIMIT = /you[’']ve hit your usage limit/i

/** Only the bare clock face: a face read without the date it names is the wrong day. */
const RETRY_FACE = /try\s+again\s+at\s+(\d{1,2}:\d{2}\s*[ap]m)\b/i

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
