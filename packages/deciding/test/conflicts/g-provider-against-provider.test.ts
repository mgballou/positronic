/**
 * Conflict row G: provider against provider. A pool names its own settings
 * file and permission mode, so a gateway pane carries its own settings and never
 * another provider's (proposal 007, row G). A pool
 * may not name `bypassPermissions`, which would make the settings file mean
 * nothing.
 */

import { describe, expect, it } from 'vitest'

import { loadConfig } from '../../src/config.js'
import { argsFor, poolAgentFor } from '../../src/task-agent.js'

const SETTINGS = '/Users/someone/projects/assistant/scripts/gateway-permissions.json'

const config = (pools: unknown) =>
  loadConfig({
    version: 1,
    agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
    zone: 'America/New_York',
    lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
    budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
    pools,
  })

const POOLS = {
  claude: { concurrency: 3 },
  gateway: { concurrency: 2, agent: { permissionMode: 'dontAsk' as const, settings: SETTINGS } },
}

describe('G: each pool carries its own settings file', () => {
  it('gives the gateway pool its settings and the Claude pool none', () => {
    expect(poolAgentFor('gateway', POOLS)).toEqual({ permissionMode: 'dontAsk', settings: SETTINGS })
    expect(poolAgentFor('claude', POOLS)).toEqual({})
  })

  it('turns the pool block into arguments on a Claude pane and on no other kind', () => {
    const agent = poolAgentFor('gateway', POOLS)

    expect(argsFor('claude', {}, undefined, agent)).toEqual([
      '--permission-mode',
      'dontAsk',
      '--settings',
      SETTINGS,
    ])
    for (const kind of ['codex', 'pi', 'cursor', 'copilot']) {
      expect(argsFor(kind, {}, '/tmp/repo', agent).join(' ')).not.toContain(SETTINGS)
    }
  })

  it('refuses a pool that skips every permission check, which would void its settings file', () => {
    const out = config({ gateway: { concurrency: 2, agent: { permissionMode: 'bypassPermissions' } } })

    expect(out.kind).toBe('refused')
  })

  it('refuses a settings path that moves with the pane working directory', () => {
    expect(config({ gateway: { concurrency: 2, agent: { settings: 'scripts/gateway.json' } } }).kind).toBe('refused')
  })
})

/**
 * Row G's third clause, "a local model server is a resource lock" (proposal
 * 007, row G), is unbuilt. A pool declares no server. But the `pi`
 * task agent kind is a local-model runner: it launches `--provider ollama`
 * with no host, so it uses the machine's default server unless the agent sets
 * `OLLAMA_HOST` through `env`. Two lanes or instances whose `pi` agents use one
 * server have no lock that makes them take turns. The todo holds the place; it
 * becomes a test when the lock exists.
 */
describe('G: a local model server has no lock yet', () => {
  it.todo('G: two pi panes on one local Ollama server take turns under a machine resource lock — not built yet')
})
