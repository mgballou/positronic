/**
 * **OpenCode.** Start as assistant-core gives it: `--standalone --auto`, and
 * the model through `OPENCODE_CONFIG_CONTENT`, since the v2 TUI has no model
 * flag. The root is `OPENCODE_CONFIG_DIR`, as `apps/cli/src/chat.ts` sets it;
 * that moves config only, not OpenCode's data and state.
 *
 * Readiness recognises a start that failed (the 5 October probe) and the
 * refusal OpenCode prints and carries on past. Usage is `null`: OpenCode's
 * spend is read by `opencode stats`, not off its pane.
 */

import type { IntegrationAdapter } from '../integration-adapter.js'
import { declaredModels, startWith, type HarnessAdapterOptions } from './harness.js'
import { readUnrecorded } from './unrecorded.js'

export const OPENCODE_START_FAILURE = /^PlatformError: /

/** `Permission denied: shell`, measured on OpenCode 2.0.20. */
export const OPENCODE_REFUSAL = /^Permission denied: \S+$/

export const opencodeAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  discover: declaredModels(options.models),
  start: startWith('opencode', 'opencode', options, (request) => ({
    args: ['--standalone', '--auto'],
    ...(request.model.length === 0 ? {} : { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: request.model }) } }),
  })),
  readiness: readUnrecorded('opencode', {
    startFailure: OPENCODE_START_FAILURE,
    refusal: OPENCODE_REFUSAL,
  }),
  usage: () => null,
})
