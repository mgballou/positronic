/**
 * **GitHub Copilot CLI.** Start as assistant-core's `argsFor` gives it
 * (`--allow-all-tools`, `--model=`), with `COPILOT_HOME` for the root.
 *
 * The only Copilot output recorded is a start that failed (the 5 October
 * probe), so that is the one thing readiness recognises. Usage is `null`:
 * Copilot exposes AI credits, not spend or a window (`calibrate.ts`).
 */

import type { IntegrationAdapter } from '../integration-adapter.js'
import { declaredModels, startWith, type HarnessAdapterOptions } from './harness.js'
import { readUnrecorded } from './unrecorded.js'

export const COPILOT_START_FAILURE = /^Failed to extract bundled package: /

export const copilotAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  discover: declaredModels(options.models),
  start: startWith('copilot', 'copilot', options, (request) => ({
    args: ['--allow-all-tools', ...(request.model.length === 0 ? [] : [`--model=${request.model}`])],
  })),
  readiness: readUnrecorded('copilot', { startFailure: COPILOT_START_FAILURE }),
  usage: () => null,
})
