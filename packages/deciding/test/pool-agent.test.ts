/**
 * **A pool says how its Claude panes start: a permission mode and a settings file.**
 *
 * An interactive pane started in the login's default mode can stop at the
 * first tool call that needs a permission decision and sit to the backstop.
 * `pools.<name>.agent` is the place to say otherwise, and these are its rules:
 * a mode `claude --permission-mode` accepts, never `bypassPermissions`, an
 * absolute settings path, and nothing at all when it is absent.
 */

import { describe, expect, it } from 'vitest'

import { CLAUDE_PERMISSION_MODES, POOL_PERMISSION_MODES, loadConfig } from '../src/config.js'
import { argsFor, poolAgentFor } from '../src/task-agent.js'

const SETTINGS = '/Users/someone/projects/assistant/scripts/gateway-permissions.json'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

const withGateway = (agent: unknown, over: Record<string, unknown> = {}) =>
  loadConfig(
    v1({ pools: { claude: { concurrency: 3 }, gateway: { concurrency: 2, agent } }, ...over }),
  )

const why = (out: ReturnType<typeof loadConfig>): string =>
  out.kind === 'refused' ? out.why : ''

describe("a pool's agent block", () => {
  it('loads a mode and a settings file, and keeps both', () => {
    const out = withGateway({ permissionMode: 'dontAsk', settings: SETTINGS })

    expect(out.kind).toBe('loaded')
    expect(out.kind === 'loaded' ? out.config.pools?.['gateway']?.agent : undefined).toEqual({
      permissionMode: 'dontAsk',
      settings: SETTINGS,
    })
  })

  it('accepts every mode the CLI names but one', () => {
    expect([...POOL_PERMISSION_MODES, 'bypassPermissions'].sort()).toEqual(
      [...CLAUDE_PERMISSION_MODES].sort(),
    )
    for (const mode of POOL_PERMISSION_MODES) {
      expect(withGateway({ permissionMode: mode }).kind).toBe('loaded')
    }
  })

  /** The one mode that would make the allowlist in `settings` mean nothing. */
  it('refuses bypassPermissions, and says why', () => {
    const out = withGateway({ permissionMode: 'bypassPermissions', settings: SETTINGS })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('pools.gateway.agent.permissionMode')
    expect(why(out)).toContain('bypassPermissions skips every permission check')
  })

  it('refuses a mode the CLI does not accept, and names the ones it does', () => {
    const out = withGateway({ permissionMode: 'yolo' })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('"yolo" is not a mode')
    expect(why(out)).toContain('dontAsk')
  })

  /** The pane's working directory is the row's repo, so a relative path moves with it. */
  it('refuses a settings path that is not absolute', () => {
    const out = withGateway({ settings: 'scripts/gateway-permissions.json' })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('pools.gateway.agent.settings')
  })

  it('refuses a key it does not know, rather than dropping it', () => {
    const out = withGateway({ permissionMod: 'dontAsk' })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('permissionMod')
  })

  /** Claude's flags, sent to a Codex pane, would be dropped without a word. */
  it('refuses a table link of another kind into the pool', () => {
    const out = withGateway(
      { permissionMode: 'dontAsk' },
      { taskAgents: { byClass: { relay: { kind: 'codex', pool: 'gateway' } } } },
    )

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('taskAgents.byClass.relay[0] starts codex in pool "gateway"')
  })

  it('loads a Claude link into the pool', () => {
    const out = withGateway(
      { permissionMode: 'dontAsk' },
      { taskAgents: { byClass: { relay: { model: 'relay-5.3', pool: 'gateway' } } } },
    )

    expect(out.kind).toBe('loaded')
  })
})

describe('which agent block a pane reads', () => {
  const POOLS = {
    gateway: { concurrency: 2, agent: { permissionMode: 'dontAsk' as const, settings: SETTINGS } },
    'gateway-heavy': { concurrency: 1, parent: 'gateway', agent: { permissionMode: 'plan' as const } },
    'gateway-light': { concurrency: 1, parent: 'gateway' },
    claude: { concurrency: 3 },
  }

  it("is the pool's own", () => {
    expect(poolAgentFor('gateway', POOLS)).toEqual({
      permissionMode: 'dontAsk',
      settings: SETTINGS,
    })
  })

  it("is the parent's, under a child that names none", () => {
    expect(poolAgentFor('gateway-light', POOLS)).toEqual(poolAgentFor('gateway', POOLS))
  })

  it("is the child's own key first, then the parent's for the rest", () => {
    expect(poolAgentFor('gateway-heavy', POOLS)).toEqual({
      permissionMode: 'plan',
      settings: SETTINGS,
    })
  })

  it('is nothing for a pool with none, an undeclared pool, or no table', () => {
    expect(poolAgentFor('claude', POOLS)).toEqual({})
    expect(poolAgentFor('nowhere', POOLS)).toEqual({})
    expect(poolAgentFor('gateway', undefined)).toEqual({})
  })
})

describe('the arguments a pool agent block becomes', () => {
  const agent = { permissionMode: 'dontAsk' as const, settings: SETTINGS }

  it('follows the model and effort on a Claude pane', () => {
    expect(argsFor('claude', { model: 'relay-5.3', effort: 'high' }, undefined, agent)).toEqual([
      '--model',
      'relay-5.3',
      '--effort',
      'high',
      '--permission-mode',
      'dontAsk',
      '--settings',
      SETTINGS,
    ])
  })

  it('sends only the key that is set', () => {
    expect(argsFor('claude', {}, undefined, { permissionMode: 'acceptEdits' })).toEqual([
      '--permission-mode',
      'acceptEdits',
    ])
  })

  it('is nothing at all when absent, which is the start every pool had before', () => {
    expect(argsFor('claude', { model: 'relay-5.3' }, undefined, {})).toEqual([
      '--model',
      'relay-5.3',
    ])
    expect(argsFor('claude', { model: 'relay-5.3' })).toEqual(['--model', 'relay-5.3'])
  })

  it('never reaches another kind', () => {
    for (const kind of ['codex', 'pi', 'cursor', 'copilot']) {
      const args = argsFor(kind, { model: 'm' }, '/tmp/agent-repo', agent).join(' ')
      expect(args).not.toContain('--permission-mode')
      expect(args).not.toContain(SETTINGS)
    }
  })
})
