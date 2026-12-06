/**
 * **An adapter's own start plus `launchArgsFor` is `argsFor`, with nothing twice.**
 *
 * The adapters send their base arguments and the request's model, then the
 * request's `args`. Passing `argsFor` whole as `args` repeats `--approve-for-me`
 * and the model, and Codex refuses a repeated flag at start. `launchArgsFor` is
 * only what the adapter lacks. These tests run each kind's real adapter.
 */

import { describe, expect, it } from 'vitest'

import { HARNESS_ADAPTERS } from '../src/adapters/registry.js'
import type { HarnessAdapterName } from '../src/adapters/harness.js'
import { argsFor, launchArgsFor, type ChosenAgent } from '../src/task-agent.js'

const KINDS: readonly (readonly [string, HarnessAdapterName])[] = [
  ['claude', 'claude-code'], ['codex', 'codex'], ['copilot', 'copilot'],
  ['cursor', 'cursor'], ['pi', 'pi'], ['opencode', 'opencode'],
]
const POOL = { permissionMode: 'dontAsk', settings: '/etc/positronic/unattended.json' } as const
const REPO = '/agent-repo'

const launched = async (kind: string, adapter: HarnessAdapterName, chosen: ChosenAgent): Promise<readonly string[]> => {
  let args: readonly string[] = []
  await HARNESS_ADAPTERS[adapter]({
    configRoot: '/tmp/config-root',
    launch: async (launch) => { args = launch.args; return { runner: 'work:pane-1' } },
  }).start({
    name: 't', cwd: '/tmp/t', model: chosen.model ?? '', args: launchArgsFor(kind, chosen, REPO, POOL),
  })
  return args
}

describe('launchArgsFor', () => {
  for (const [kind, adapter] of KINDS) {
    it(`gives ${kind} every flag argsFor names, and none twice`, async () => {
      const chosen: ChosenAgent = { model: 'm-1', effort: 'high' }
      const sent = await launched(kind, adapter, chosen)
      expect([...sent].sort()).toEqual([...argsFor(kind, chosen, REPO, POOL)].sort())
    })
  }

  it('carries the pool permission mode and settings for claude only', () => {
    const chosen: ChosenAgent = { model: 'm-1', effort: 'high' }
    expect(launchArgsFor('claude', chosen, REPO, POOL)).toEqual([
      '--effort', 'high', '--permission-mode', 'dontAsk', '--settings', '/etc/positronic/unattended.json',
    ])
    expect(launchArgsFor('codex', chosen, REPO, POOL)).toEqual(['--add-dir', '/agent-repo/var', '-c', 'model_reasoning_effort="high"'])
    expect(launchArgsFor('copilot', chosen, REPO, POOL)).toEqual(['--add-dir=/agent-repo/var', '--effort=high'])
  })

  it('is empty when nothing routed, pooled or granted is known', () => {
    for (const [kind] of KINDS) expect(launchArgsFor(kind, { model: 'm-1' })).toEqual([])
  })
})
