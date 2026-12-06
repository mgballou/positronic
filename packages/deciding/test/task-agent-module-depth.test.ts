import { describe, expect, it } from 'vitest'

import {
  argsFor,
  benchedPoolNamedBy,
  claudeArgsFor,
  droppedLinksFor,
  isBenched,
  poolAgentFor,
  poolFor,
  reviewerAbove,
  runnerChainFor,
  runnerEntriesOf,
  servedChainFor,
  whyLinkCannotRun,
  whyModelCannotRun,
} from '../src/task-agent.js'

describe('task agent choices', () => {
  it('normalizes a missing, single, or chained runner entry', () => {
    const single = { kind: 'pi' as const, model: 'qwen3:8b' }
    const chain = [single, { kind: 'codex' as const, model: 'gpt-5.6-terra' }]

    expect(runnerEntriesOf(undefined)).toEqual([])
    expect(runnerEntriesOf(single)).toEqual([single])
    expect(runnerEntriesOf(chain)).toEqual(chain)
  })

  it('uses an override as a whole entry and carries every configured field', () => {
    const table = {
      default: { effort: 'high' as const },
      byClass: {
        render: { kind: 'codex' as const, model: 'gpt-5.6-terra', pool: 'codex-heavy' },
      },
    }
    const task = {
      class: 'render',
      agent: {
        kind: 'claude' as const,
        model: 'claude-opus-5',
        effort: 'medium' as const,
        pool: 'claude-review',
        arm: 'anthropic',
        role: 'reviewer',
        throttle: { spendPct: 50 },
        waitMinutes: 12,
        envFile: '/tmp/claude-env.zsh',
        settings: '/tmp/claude-settings.zsh',
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-profile' },
      },
    }

    expect(runnerChainFor(task, table)).toEqual([
      {
        kind: 'claude',
        model: 'claude-opus-5',
        effort: 'medium',
        pool: 'claude-review',
        arm: 'anthropic',
        role: 'reviewer',
        throttle: { spendPct: 50 },
        waitMinutes: 12,
        envFile: '/tmp/claude-env.zsh',
        settings: '/tmp/claude-settings.zsh',
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-profile' },
      },
      { effort: 'high' },
    ])
  })

  it('resolves every runner kind, its explicit pool, and a missing pool', () => {
    const table = {
      default: {},
      byClass: {
        claude: { kind: 'claude' as const, pool: 'claude-review' },
        codex: { kind: 'codex' as const, pool: 'codex-heavy' },
        pi: { kind: 'pi' as const },
        cursor: { kind: 'cursor' as const },
        copilot: { kind: 'copilot' as const },
        opencode: { kind: 'opencode' as const },
      },
    }

    expect(
      ['claude', 'codex', 'pi', 'cursor', 'copilot', 'opencode'].map((kind) =>
        runnerChainFor({ class: kind }, table)[0],
      ),
    ).toEqual([
      { kind: 'claude', pool: 'claude-review' },
      { kind: 'codex', pool: 'codex-heavy' },
      { kind: 'pi' },
      { kind: 'cursor' },
      { kind: 'copilot' },
      { kind: 'opencode' },
    ])
    expect(poolFor({ kind: 'codex', pool: 'codex-heavy' }, 'claude')).toBe('codex-heavy')
    expect(poolFor({ kind: 'codex' }, 'codex')).toBe('codex')
  })
})

describe('pool behavior', () => {
  const pools = {
    claude: {
      concurrency: 3,
      benched: true,
      agent: { permissionMode: 'dontAsk' as const, settings: '/tmp/claude.json' },
    },
    'claude-review': {
      concurrency: 1,
      parent: 'claude',
      agent: { settings: '/tmp/review.json' },
    },
    codex: { concurrency: 2 },
  }

  it('inherits pool settings from parents while keeping the child setting', () => {
    expect(poolAgentFor('claude-review', pools)).toEqual({
      permissionMode: 'dontAsk',
      settings: '/tmp/review.json',
    })
    expect(poolAgentFor('codex', pools)).toEqual({})
    expect(poolAgentFor('claude-review', undefined)).toEqual({})
  })

  it('treats a bench as applying to descendants, not siblings or an absent table', () => {
    expect(isBenched('claude', pools)).toBe(true)
    expect(isBenched('claude-review', pools)).toBe(true)
    expect(isBenched('codex', pools)).toBe(false)
    expect(isBenched('claude', undefined)).toBe(false)
  })

  it('removes pinned and benched choices and reports a pool explicitly named by a row', () => {
    const table = {
      default: {},
      byClass: {
        work: [
          { kind: 'claude' as const, pool: 'claude-review' },
          { kind: 'codex' as const, pool: 'codex' },
        ],
      },
    }
    expect(
      runnerChainFor({ class: 'work' }, table).filter(
        (choice) => !isBenched(poolFor(choice, choice.kind ?? 'claude'), pools),
      ),
    ).toEqual([{ kind: 'codex', pool: 'codex' }])
    expect(
      benchedPoolNamedBy({ class: 'work', agent: { kind: 'claude' } }, table, 'claude', pools),
    ).toBe('claude')
    expect(benchedPoolNamedBy({ class: 'work' }, table, 'claude', pools)).toBeNull()
    expect(benchedPoolNamedBy({ class: 'work', pools: ['claude-review'] }, table, 'claude', pools))
      .toBe('claude-review')
  })
})

describe('model admission', () => {
  it('allows a missing model and explicit endpoint overrides', () => {
    expect(whyModelCannotRun({ kind: 'codex' })).toBeNull()
    expect(whyModelCannotRun({ kind: 'codex', model: 'claude-opus-5', envFile: '/tmp/endpoint' }))
      .toBeNull()
    expect(whyModelCannotRun({ kind: 'codex', model: 'claude-opus-5', arm: 'local-proxy' }))
      .toBeNull()
    expect(whyModelCannotRun({ kind: 'codex', model: 'Claude-Opus-5' })).toBe(
      'the codex runner cannot start Claude-Opus-5 — claude-* models run on claude, cursor or copilot',
    )
  })

  it('admits model families on supported runners and keeps unknown families open', () => {
    expect(whyModelCannotRun({ kind: 'copilot', model: 'claude-sonnet-5-5' })).toBeNull()
    expect(whyModelCannotRun({ kind: 'cursor', model: 'composer-2' })).toBeNull()
    expect(whyModelCannotRun({ kind: 'claude', model: 'gpt-oss:20b' })).toBeNull()
    expect(whyModelCannotRun({ kind: 'claude', model: 'qwen3:8b' })).toBeNull()
    expect(whyLinkCannotRun({ model: 'gpt-5.6-terra' }, 'codex')).toBeNull()
    expect(whyLinkCannotRun({ model: 'gpt-5.6-terra' }, 'claude')).toContain(
      'the claude runner cannot start gpt-5.6-terra',
    )
  })

  it('keeps only runnable links and records why skipped links were dropped', () => {
    const table = {
      default: {},
      byClass: {
        work: [
          { kind: 'claude' as const, model: 'gpt-5.6-terra' },
          { kind: 'codex' as const, model: 'gpt-5.6-terra' },
        ],
      },
    }
    expect(servedChainFor({ class: 'work' }, table, 'claude')).toEqual([
      { kind: 'codex', model: 'gpt-5.6-terra' },
      {},
    ])
    expect(droppedLinksFor({ class: 'work' }, table, 'claude')).toEqual([
      {
        runner: 'claude',
        model: 'gpt-5.6-terra',
        why: 'the claude runner cannot start gpt-5.6-terra — gpt-* models run on codex, cursor or copilot',
      },
    ])
  })
})

describe('runner arguments and review tiers', () => {
  it('builds the arguments each runner accepts, with and without a repo fragment', () => {
    expect(argsFor('claude', { model: 'claude-sonnet-5-5' }, undefined, {
      permissionMode: 'dontAsk',
      settings: '/tmp/claude.json',
    })).toEqual([
      '--model',
      'claude-sonnet-5-5',
      '--permission-mode',
      'dontAsk',
      '--settings',
      '/tmp/claude.json',
    ])
    expect(argsFor('codex', { model: 'gpt-5.6-terra', effort: 'medium' }, '/tmp/agent')).toEqual([
      '--approve-for-me',
      '--add-dir',
      '/tmp/agent/var',
      '-m',
      'gpt-5.6-terra',
      '-c',
      'model_reasoning_effort="medium"',
    ])
    expect(argsFor('pi', {})).toEqual(['--provider', 'ollama', '--no-context-files'])
    expect(argsFor('opencode', {})).toEqual(['--standalone', '--auto'])
    expect(argsFor('cursor', {})).toEqual(['--force'])
    expect(argsFor('copilot', { effort: 'high' })).toEqual([
      '--allow-all-tools',
      '--effort=high',
    ])
    expect(argsFor('copilot', { model: 'claude-sonnet-5-5' }, '/tmp/agent')).toEqual([
      '--allow-all-tools',
      '--add-dir=/tmp/agent/var',
      '--model=claude-sonnet-5-5',
    ])
    expect(argsFor('not-a-runner', {})).toEqual([])
    expect(claudeArgsFor({})).toEqual([])
  })

  it('refuses review choices when no model can be ranked and chooses the next configured tier', () => {
    const tiers = {
      models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-6-astra'],
      suggestion: 'ordered for this test',
    }
    expect(reviewerAbove(undefined, tiers)).toEqual({
      kind: 'refused',
      why: 'the code task has no configured model to rank',
    })
    expect(reviewerAbove('gpt-5.6-luna', undefined)).toEqual({
      kind: 'refused',
      why: 'no review tier list ranks gpt-5.6-luna',
    })
    expect(reviewerAbove('missing', tiers)).toEqual({
      kind: 'refused',
      why: 'missing is not in the review tier list',
    })
    expect(reviewerAbove('gpt-5.6-luna', tiers)).toEqual({
      kind: 'chosen',
      model: 'gpt-5.6-terra',
    })
  })
})
