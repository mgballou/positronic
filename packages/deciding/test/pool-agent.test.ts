/**
 * **A pool says how its Claude panes start: a permission mode and a settings file.**
 *
 * 2 October: twelve interactive GLM panes in the `zai` pool each stopped at the
 * first tool call that needed a permission decision and sat to the backstop,
 * because nothing could start them in any mode but the login's own `auto`.
 * `pools.<name>.agent` is the place to say otherwise, and these are its rules:
 * a mode `claude --permission-mode` accepts, never `bypassPermissions`, an
 * absolute settings path, and nothing at all when it is absent.
 */

import { describe, expect, it } from 'vitest'

import { CLAUDE_PERMISSION_MODES, POOL_PERMISSION_MODES, loadConfig } from '../src/config.js'
import { argsFor, poolAgentFor } from '../src/task-agent.js'

const SETTINGS = '/Users/someone/projects/assistant/scripts/zai-permissions.json'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

const withZai = (agent: unknown, over: Record<string, unknown> = {}) =>
  loadConfig(
    v1({ pools: { claude: { concurrency: 3 }, zai: { concurrency: 2, agent } }, ...over }),
  )

const why = (out: ReturnType<typeof loadConfig>): string =>
  out.kind === 'refused' ? out.why : ''

describe("a pool's agent block", () => {
  it('loads a mode and a settings file, and keeps both', () => {
    const out = withZai({ permissionMode: 'dontAsk', settings: SETTINGS })

    expect(out.kind).toBe('loaded')
    expect(out.kind === 'loaded' ? out.config.pools?.['zai']?.agent : undefined).toEqual({
      permissionMode: 'dontAsk',
      settings: SETTINGS,
    })
  })

  it('accepts every mode the CLI names but one', () => {
    expect([...POOL_PERMISSION_MODES, 'bypassPermissions'].sort()).toEqual(
      [...CLAUDE_PERMISSION_MODES].sort(),
    )
    for (const mode of POOL_PERMISSION_MODES) {
      expect(withZai({ permissionMode: mode }).kind).toBe('loaded')
    }
  })

  /** The one mode that would make the allowlist in `settings` mean nothing. */
  it('refuses bypassPermissions, and says why', () => {
    const out = withZai({ permissionMode: 'bypassPermissions', settings: SETTINGS })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('pools.zai.agent.permissionMode')
    expect(why(out)).toContain('bypassPermissions skips every permission check')
  })

  it('refuses a mode the CLI does not accept, and names the ones it does', () => {
    const out = withZai({ permissionMode: 'yolo' })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('"yolo" is not a mode')
    expect(why(out)).toContain('dontAsk')
  })

  /** The pane's working directory is the row's repo, so a relative path moves with it. */
  it('refuses a settings path that is not absolute', () => {
    const out = withZai({ settings: 'scripts/zai-permissions.json' })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('pools.zai.agent.settings')
  })

  it('refuses a key it does not know, rather than dropping it', () => {
    const out = withZai({ permissionMod: 'dontAsk' })

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('permissionMod')
  })

  /** Claude's flags, sent to a Codex pane, would be dropped without a word. */
  it('refuses a table link of another kind into the pool', () => {
    const out = withZai(
      { permissionMode: 'dontAsk' },
      { taskAgents: { byClass: { glm: { kind: 'codex', pool: 'zai' } } } },
    )

    expect(out.kind).toBe('refused')
    expect(why(out)).toContain('taskAgents.byClass.glm[0] starts codex in pool "zai"')
  })

  it('loads a Claude link into the pool', () => {
    const out = withZai(
      { permissionMode: 'dontAsk' },
      { taskAgents: { byClass: { glm: { model: 'glm-5.3', pool: 'zai' } } } },
    )

    expect(out.kind).toBe('loaded')
  })
})

describe('which agent block a pane reads', () => {
  const POOLS = {
    zai: { concurrency: 2, agent: { permissionMode: 'dontAsk' as const, settings: SETTINGS } },
    'zai-heavy': { concurrency: 1, parent: 'zai', agent: { permissionMode: 'plan' as const } },
    'zai-light': { concurrency: 1, parent: 'zai' },
    claude: { concurrency: 3 },
  }

  it("is the pool's own", () => {
    expect(poolAgentFor('zai', POOLS)).toEqual({
      permissionMode: 'dontAsk',
      settings: SETTINGS,
    })
  })

  it("is the parent's, under a child that names none", () => {
    expect(poolAgentFor('zai-light', POOLS)).toEqual(poolAgentFor('zai', POOLS))
  })

  it("is the child's own key first, then the parent's for the rest", () => {
    expect(poolAgentFor('zai-heavy', POOLS)).toEqual({
      permissionMode: 'plan',
      settings: SETTINGS,
    })
  })

  it('is nothing for a pool with none, an undeclared pool, or no table', () => {
    expect(poolAgentFor('claude', POOLS)).toEqual({})
    expect(poolAgentFor('nowhere', POOLS)).toEqual({})
    expect(poolAgentFor('zai', undefined)).toEqual({})
  })
})

describe('the arguments a pool agent block becomes', () => {
  const agent = { permissionMode: 'dontAsk' as const, settings: SETTINGS }

  it('follows the model and effort on a Claude pane', () => {
    expect(argsFor('claude', { model: 'glm-5.3', effort: 'high' }, undefined, agent)).toEqual([
      '--model',
      'glm-5.3',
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
    expect(argsFor('claude', { model: 'glm-5.3' }, undefined, {})).toEqual([
      '--model',
      'glm-5.3',
    ])
    expect(argsFor('claude', { model: 'glm-5.3' })).toEqual(['--model', 'glm-5.3'])
  })

  it('never reaches another kind', () => {
    for (const kind of ['codex', 'pi', 'cursor', 'copilot']) {
      const args = argsFor(kind, { model: 'm' }, '/tmp/agent-repo', agent).join(' ')
      expect(args).not.toContain('--permission-mode')
      expect(args).not.toContain(SETTINGS)
    }
  })
})
