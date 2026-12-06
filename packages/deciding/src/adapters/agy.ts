import type { IntegrationAdapter } from '../integration-adapter.js'
import { declaredModels, startWith, type HarnessAdapterOptions } from './harness.js'
import { readUnrecorded } from './unrecorded.js'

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
  readiness: readUnrecorded('agy', { startFailure: /^Error:/ }),
  usage: () => null,
})
