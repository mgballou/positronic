import { describe, expect, it } from 'vitest'

import { loadConfig } from '../src/config.js'
import {
  agentFor,
  argsFor,
  claudeArgsFor,
  RUNNER_EXECUTABLE,
  RUNNER_FAULT_KIND,
  RUNNER_FAULT_NAMES,
  RUNNER_FAULT_PRE_START,
  reviewerAbove,
  runnerEnvFor,
  runnerChainFor,
  whyModelCannotRun,
} from '../src/task-agent.js'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

const TABLE = {
  default: { effort: 'high' as const },
  byClass: {
    probe: { model: 'claude-haiku-4-5-20251001' },
    research: { model: 'claude-sonnet-5-5', effort: 'medium' as const },
  },
}

describe('which agent a task gets', () => {
  it('is nothing at all when the config names no table', () => {
    expect(agentFor({ class: 'research' }, undefined)).toEqual({})
    expect(claudeArgsFor(agentFor({ class: 'research' }, undefined))).toEqual([])
  })

  it('is its class entry, over the default', () => {
    expect(agentFor({ class: 'research' }, TABLE)).toEqual({
      model: 'claude-sonnet-5-5',
      effort: 'medium',
    })
  })

  it('merges per key, so a class that names only a model keeps the default effort', () => {
    expect(agentFor({ class: 'probe' }, TABLE)).toEqual({
      model: 'claude-haiku-4-5-20251001',
      effort: 'high',
    })
  })

  it('is the default for a class the table does not name, or a row with no class', () => {
    expect(agentFor({ class: 'render' }, TABLE)).toEqual({ effort: 'high' })
    expect(agentFor({}, TABLE)).toEqual({ effort: 'high' })
  })

  /**
   * The point of the per-key merge for a field that is not an argument: a class
   * that only wants a different endpoint says so and keeps everything else.
   */
  it('merges an envFile per key too, and absent stays absent', () => {
    const table = {
      default: { model: 'claude-sonnet-5-5', effort: 'high' as const },
      byClass: { relay: { envFile: '/Users/someone/scripts/runner-env.zsh' } },
    }
    expect(agentFor({ class: 'relay' }, table)).toEqual({
      model: 'claude-sonnet-5-5',
      effort: 'high',
      envFile: '/Users/someone/scripts/runner-env.zsh',
    })
    expect(agentFor({ class: 'other' }, table)).toEqual({
      model: 'claude-sonnet-5-5',
      effort: 'high',
    })
    expect(Object.hasOwn(agentFor({ class: 'other' }, table), 'envFile')).toBe(false)
  })

  it('merges a settings file per key too, and absent stays absent', () => {
    const table = {
      default: { model: 'claude-sonnet-5-5', effort: 'high' as const },
      byClass: { relay: { settings: '/Users/someone/scripts/relay-settings.zsh' } },
    }
    expect(agentFor({ class: 'relay' }, table)).toEqual({
      model: 'claude-sonnet-5-5',
      effort: 'high',
      settings: '/Users/someone/scripts/relay-settings.zsh',
    })
    expect(Object.hasOwn(agentFor({ class: 'other' }, table), 'settings')).toBe(false)
  })

  /** It is environment, not an argument, and `argsFor` may never make it one. */
  it('keeps an envFile out of the arguments for every runner kind', () => {
    const chosen = { model: 'relay-5.3', envFile: '/Users/someone/scripts/runner-env.zsh' }
    expect(claudeArgsFor(chosen)).toEqual(['--model', 'relay-5.3'])
    expect(argsFor('claude', chosen).join(' ')).not.toContain('runner-env')
    expect(argsFor('codex', chosen).join(' ')).not.toContain('runner-env')
    expect(argsFor('pi', chosen).join(' ')).not.toContain('runner-env')
  })

  it('keeps a settings file out of the arguments for every runner kind', () => {
    const chosen = { model: 'relay-5.3', settings: '/Users/someone/scripts/relay-settings.zsh' }
    expect(argsFor('claude', chosen).join(' ')).not.toContain('relay-settings')
    expect(argsFor('codex', chosen).join(' ')).not.toContain('relay-settings')
    expect(argsFor('pi', chosen).join(' ')).not.toContain('relay-settings')
  })
})

describe('which agent a task gets', () => {
  /**
   * It inherited the class's `effort: 'medium'` until 23 September. A row's own
   * `agent` replaces its class's chain now, because a per-field merge is what
   * put a Claude model on a Codex runner. It still stands on the table's
   * `default` — `effort: 'high'` here — which is the one base that cannot name
   * another runner's model.
   */
  it('replaces its class with the row override rather than merging into it', () => {
    expect(agentFor({ class: 'research', agent: { model: 'claude-opus-5' } }, TABLE)).toEqual({
      model: 'claude-opus-5',
      effort: 'high',
    })
  })

  it('turns into the flags the claude CLI takes', () => {
    expect(claudeArgsFor({ model: 'claude-sonnet-5-5', effort: 'medium' })).toEqual([
      '--model',
      'claude-sonnet-5-5',
      '--effort',
      'medium',
    ])
    expect(claudeArgsFor({ effort: 'max' })).toEqual(['--effort', 'max'])
  })

  it('uses the native arguments each non-Claude runner expects', () => {
    expect(argsFor('codex', { model: 'gpt-5.6-terra', effort: 'medium' })).toEqual([
      '--approve-for-me',
      '-m',
      'gpt-5.6-terra',
      '-c',
      'model_reasoning_effort="medium"',
    ])
    expect(argsFor('codex', { model: 'gpt-5.6-terra' }, '/tmp/agent-repo')).toEqual([
      '--approve-for-me',
      '--add-dir',
      '/tmp/agent-repo/var',
      '-m',
      'gpt-5.6-terra',
    ])
    expect(argsFor('pi', { model: 'qwen3:8b' })).toEqual([
      '--provider',
      'ollama',
      '--model',
      'qwen3:8b',
      '--no-context-files',
    ])
  })

  it('starts the OpenCode TUI so a later pane prompt can be typed', () => {
    expect(argsFor('opencode', { model: 'opencode/big-pickle' })).toEqual([
      '--standalone',
      '--auto',
    ])
    expect(argsFor('opencode', {})).toEqual(['--standalone', '--auto'])
  })

  it('passes the selected model to the OpenCode TUI as inline configuration', () => {
    expect(runnerEnvFor('opencode', { model: 'opencode/big-pickle' })).toEqual({
      OPENCODE_CONFIG_CONTENT: '{"model":"opencode/big-pickle"}',
    })
    expect(runnerEnvFor('opencode', {})).toBeUndefined()
    expect(runnerEnvFor('codex', { model: 'gpt-5' })).toBeUndefined()
  })

  it('reports a missing OpenCode executable before start', () => {
    expect(RUNNER_FAULT_NAMES).toContain('opencode-not-found')
    expect(RUNNER_FAULT_KIND['opencode-not-found']).toBe('opencode')
    expect(RUNNER_FAULT_PRE_START['opencode-not-found']).toBe(true)
    expect(RUNNER_EXECUTABLE.opencode).toBe('opencode')
  })
})

describe('runnerChainFor', () => {
  it('produces a single element for a single-object class entry', () => {
    expect(runnerChainFor({ class: 'probe' }, TABLE)).toEqual([
      { model: 'claude-haiku-4-5-20251001', effort: 'high' },
    ])
  })

  it('returns only the default when the class has no entry', () => {
    expect(runnerChainFor({ class: 'render' }, TABLE)).toEqual([{ effort: 'high' }])
    expect(runnerChainFor({}, TABLE)).toEqual([{ effort: 'high' }])
  })

  it('returns [{}] for a task with no table', () => {
    expect(runnerChainFor({ class: 'research' }, undefined)).toEqual([{}])
  })

  it('iterates an array class entry and appends the default as last resort', () => {
    const table = {
      default: { effort: 'high' as const },
      byClass: {
        code: [
          { kind: 'codex' as const, model: 'gpt-5.6-terra' },
          { kind: 'pi' as const, model: 'qwen3:8b' },
        ],
      },
    }
    const chain = runnerChainFor({ class: 'code' }, table)
    expect(chain).toEqual([
      { kind: 'codex', model: 'gpt-5.6-terra', effort: 'high' },
      { kind: 'pi', model: 'qwen3:8b', effort: 'high' },
      { effort: 'high' },
    ])
  })

  it('does not append the default when the chain already ends on the default kind', () => {
    const table = {
      default: { effort: 'high' as const },
      byClass: {
        code: [{ kind: 'codex' as const }, { effort: 'medium' as const }],
      },
    }
    const chain = runnerChainFor({ class: 'code' }, table)
    expect(chain).toHaveLength(2)
    expect(chain[1]).toEqual({ effort: 'medium' })
  })

  it('keeps a Codex-only default effort off a Claude row link', () => {
    const table = {
      default: { kind: 'codex' as const, model: 'gpt-6.3-astra', effort: 'persistent' },
      byClass: {},
    }
    const agent = { kind: 'claude' as const, model: 'claude-opus-5-6' }
    expect(runnerChainFor({ agent }, table)).toEqual([agent, table.default])
    expect(runnerChainFor({ agent: { ...agent, effort: 'high' } }, table)[0]).toEqual({ ...agent, effort: 'high' })
  })

  it('uses row entries over class entries when both are present', () => {
    const table = {
      default: {},
      byClass: { code: { kind: 'codex' as const } },
    }
    const chain = runnerChainFor({ class: 'code', agent: [{ kind: 'pi' as const }] }, table)
    expect(chain[0]).toEqual({ kind: 'pi' })
  })

  it('agentFor still returns the first entry for backward compatibility', () => {
    const table = {
      default: { effort: 'high' as const },
      byClass: {
        code: [{ kind: 'codex' as const, model: 'gpt-5.6-terra' }, { kind: 'pi' as const }],
      },
    }
    expect(agentFor({ class: 'code' }, table)).toEqual({
      kind: 'codex',
      model: 'gpt-5.6-terra',
      effort: 'high',
    })
  })
})

describe('review tiers', () => {
  const suggested = {
    models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-6-astra'],
    suggestion: 'The owner’s 18 September suggestion; unmeasured.',
  }

  it('selects the next model above the code author from config data', () => {
    expect(reviewerAbove('gpt-5.6-luna', suggested)).toEqual({
      kind: 'chosen',
      model: 'gpt-5.6-terra',
    })
    expect(
      reviewerAbove('gpt-5.6-luna', {
        ...suggested,
        models: ['gpt-5.6-luna', 'gpt-6-astra'],
      }),
    ).toEqual({ kind: 'chosen', model: 'gpt-6-astra' })
  })

  it('refuses an equal or lower review instead of silently downgrading', () => {
    expect(reviewerAbove('gpt-6-astra', suggested)).toEqual({
      kind: 'refused',
      why: 'gpt-6-astra is already the highest configured review tier',
    })
  })

  it('reads the provisional order from config, including its unmeasured source', () => {
    const out = loadConfig(v1({ reviewTiers: suggested }))
    expect(out.kind === 'loaded' ? out.config.reviewTiers : null).toEqual(suggested)
  })
})

describe('the taskAgents config', () => {
  it('is optional, and absent stays absent', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.taskAgents : null).toBeUndefined()
  })

  it('loads a table, and a class no row uses is fine', () => {
    const out = loadConfig(
      v1({ taskAgents: { byClass: { ...TABLE.byClass, nobody: { model: 'claude-opus-5' } } } }),
    )
    expect(out.kind).toBe('loaded')
    expect(out.kind === 'loaded' ? out.config.taskAgents?.default : null).toEqual({})
  })

  it('accepts opencode as a runner kind on a queue class', () => {
    const out = loadConfig(v1({ taskAgents: { byClass: { code: { kind: 'opencode' } } } }))
    expect(out.kind).toBe('loaded')
  })

  it('accepts a runner selection on both a class and a row', () => {
    expect(
      agentFor(
        { class: 'render', agent: { kind: 'pi', model: 'qwen3:8b' } },
        { default: {}, byClass: { render: { kind: 'codex', model: 'gpt-5.6-terra' } } },
      ),
    ).toEqual({ kind: 'pi', model: 'qwen3:8b' })
  })

  it('refuses an effort the CLI does not take, naming the key', () => {
    const out = loadConfig(
      v1({
        taskAgents: { byClass: { research: { model: 'claude-sonnet-5-5', effort: 'huge' } } },
      }),
    )
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('taskAgents.byClass.research')
  })

  it('accepts each effort published for a Codex model and forwards it to the launcher', () => {
    const model = 'gpt-6.3-astra'
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
      const agent = { kind: 'codex' as const, model, effort }
      const out = loadConfig(v1({ taskAgents: { default: { kind: 'codex', model }, byClass: { research: { effort } } } }))
      expect(out.kind).toBe('loaded')
      expect(argsFor('codex', agent)).toContain(`model_reasoning_effort="${effort}"`)
    }
  })

  it('starts Claude only at an effort Claude takes, whatever Codex publishes', () => {
    expect(whyModelCannotRun({ kind: 'claude', model: 'claude-opus-5-6', effort: 'max' })).toBeNull()
    expect(whyModelCannotRun({ model: 'claude-opus-5-6', effort: 'persistent' })).toBe(
      'the claude runner cannot use reasoning effort persistent',
    )
  })

  it('refuses a blank model', () => {
    expect(loadConfig(v1({ taskAgents: { default: { model: '' } } })).kind).toBe('refused')
  })

  it('accepts an array of runners for a class', () => {
    const out = loadConfig(
      v1({
        taskAgents: {
          byClass: {
            code: [
              { kind: 'codex', model: 'gpt-5.6-terra' },
              { kind: 'pi', model: 'qwen3:8b' },
            ],
          },
        },
      }),
    )
    expect(out.kind).toBe('loaded')
  })
})

describe('the taskAgents config', () => {
  it('loads an envFile on a class, and carries it through the chain', () => {
    const out = loadConfig(
      v1({
        taskAgents: {
          byClass: { relay: { model: 'relay-5.3', envFile: '/Users/someone/scripts/gateway-env.zsh' } },
        },
      }),
    )
    expect(out.kind).toBe('loaded')
    const table = out.kind === 'loaded' ? out.config.taskAgents : undefined
    expect(runnerChainFor({ class: 'relay' }, table)).toEqual([
      { model: 'relay-5.3', envFile: '/Users/someone/scripts/gateway-env.zsh' },
    ])
  })

  /**
   * The pane's working directory is the repo the row writes to, so a relative
   * path would resolve somewhere different for every row that used it.
   */
  it('refuses an envFile that is not absolute', () => {
    const out = loadConfig(
      v1({ taskAgents: { byClass: { relay: { envFile: 'scripts/gateway-env.zsh' } } } }),
    )
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('taskAgents.byClass.relay')
  })

  it('loads a settings file on a class, and carries it through the chain', () => {
    const out = loadConfig(
      v1({
        taskAgents: {
          byClass: {
            relay: { model: 'relay-5.3', settings: '/Users/someone/scripts/relay-settings.zsh' },
          },
        },
      }),
    )
    expect(out.kind).toBe('loaded')
    const table = out.kind === 'loaded' ? out.config.taskAgents : undefined
    expect(runnerChainFor({ class: 'relay' }, table)).toEqual([
      { model: 'relay-5.3', settings: '/Users/someone/scripts/relay-settings.zsh' },
    ])
  })

  it('refuses a settings file that is not absolute', () => {
    const out = loadConfig(
      v1({ taskAgents: { byClass: { relay: { settings: 'scripts/relay-settings.zsh' } } } }),
    )
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('taskAgents.byClass.relay')
  })

  it('refuses a key it does not know, rather than dropping it', () => {
    const out = loadConfig(
      v1({ taskAgents: { byClass: { probe: { modle: 'claude-haiku' } } } }),
    )
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('taskAgents.byClass.probe')
  })
})
