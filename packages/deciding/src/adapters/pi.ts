/**
 * **Pi, stubbed.** Pi is not installed on the machine the probes ran on —
 * `command -v pi` prints nothing (5 and 9 October) — so no Pi screen, usage
 * print or model list has been recorded, and its readiness and usage are not
 * written from memory.
 *
 * Start is assistant-core's `argsFor` for `pi`, with `PI_CODING_AGENT_DIR` for
 * the root; it is ported code and needs no screen. Readiness is always
 * `unreadable` naming the gap, so nothing reads a Pi pane as ready.
 */

import type { IntegrationAdapter } from '../integration-adapter.js'
import { declaredModels, startWith, type HarnessAdapterOptions } from './harness.js'

export const PI_GAP =
  'pi: no recorded screens — Pi is not installed where the probes ran (M4 readiness call 7)'

export const piAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  discover: declaredModels(options.models),
  start: startWith('pi', 'pi', options, (request) => ({
    args: ['--provider', 'ollama', ...(request.model.length === 0 ? [] : ['--model', request.model]), '--no-context-files'],
  })),
  readiness: () => ({ kind: 'unreadable', detail: PI_GAP }),
  usage: () => null,
})
