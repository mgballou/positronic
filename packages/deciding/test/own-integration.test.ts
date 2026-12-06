/**
 * **Every function that starts inference defaults to the integration the
 * assistant itself runs on** — `agent.kind` and that runner's own login — and
 * config may point a named function (a helper, a class, a row) elsewhere.
 *
 * 29 September: an assistant installed to run on Cursor had a helper opened as
 * `kind: 'claude'`, on the owner's own Claude login. Every assertion below that
 * names `cursor` or an `env` fails on the code before this change.
 */

import { describe, expect, it } from 'vitest'

import { LOGIN_ENV, loadConfig, runnerKindsOf, taskKindOf } from '../src/config.js'
import type { ConfigV1 } from '../src/config.js'
import { helperStartFor } from '../src/helper.js'
import { loginFor } from '../src/task-agent.js'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'vega', repo: '/Users/someone/projects/vega', kind: 'cursor' },
  zone: 'America/New_York',
  lanes: {},
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

const loaded = (raw: Record<string, unknown>): ConfigV1 => {
  const out = loadConfig(raw)
  if (out.kind !== 'loaded') throw new Error(out.why)
  return out.config
}

const OWN_LOGIN = { CLAUDE_CONFIG_DIR: '/Users/someone/.claude-work' }

describe('the herdr session a config records', () => {
  it('keeps herdr.socket, which every call for this assistant dials', () => {
    const config = loaded(
      v1({ herdr: { socket: '/Users/someone/.config/herdr/sessions/work/herdr.sock' } }),
    )
    expect(config.herdr.socket).toBe('/Users/someone/.config/herdr/sessions/work/herdr.sock')
  })

  it('refuses a socket that is not an absolute path', () => {
    expect(loadConfig(v1({ herdr: { socket: 'herdr.sock' } })).kind).toBe('refused')
  })

  it('leaves it absent for a config written before it, which dials what it always did', () => {
    expect(loaded(v1()).herdr.socket).toBeUndefined()
  })
})

describe("a task's kind, when nothing narrower names one", () => {
  it("is the assistant's own kind, not claude", () => {
    expect(taskKindOf(loaded(v1()))).toBe('cursor')
  })

  it('is claude only for an assistant that runs on claude', () => {
    expect(taskKindOf(loaded(v1({ agent: { name: 'a', repo: '/r' } })))).toBe('claude')
  })

  it('is tuning.taskKind when the config names one', () => {
    expect(taskKindOf(loaded(v1({ tuning: { taskKind: 'codex' } })))).toBe('codex')
  })
})

describe('a runner entry that carries a login', () => {
  it('takes env on a class entry, the default and a helper runner', () => {
    const config = loaded(
      v1({
        taskAgents: {
          default: { env: OWN_LOGIN },
          byClass: { review: { kind: 'claude', env: OWN_LOGIN } },
        },
        helper: { runner: { kind: 'claude', env: OWN_LOGIN } },
      }),
    )
    expect(config.taskAgents?.default.env).toEqual(OWN_LOGIN)
    expect(config.helper.runner?.env).toEqual(OWN_LOGIN)
  })

  it('refuses a variable name no shell could export', () => {
    expect(
      loadConfig(v1({ taskAgents: { default: { env: { 'NOT A NAME': 'x' } } } })).kind,
    ).toBe('refused')
  })

  it("takes the assistant's own login as agent.env", () => {
    const config = loaded(v1({ agent: { name: 'a', repo: '/r', env: OWN_LOGIN } }))
    expect(config.agent.env).toEqual(OWN_LOGIN)
  })

  it("refuses a helper runner's model that the kind it resolves to cannot start", () => {
    const out = loadConfig(
      v1({
        agent: { name: 'a', repo: '/r', kind: 'codex' },
        helper: { runner: { model: 'claude-opus-5' } },
      }),
    )
    expect(out.kind === 'refused' ? out.why : '').toContain('helper.runner.model')
  })
})

describe('what a helper starts on', () => {
  it("is the assistant's own kind — cursor-agent for a Cursor assistant", () => {
    const start = helperStartFor({ kind: 'cursor' })
    expect(start.kind).toBe('cursor')
    expect(start.args).toEqual(['--force'])
  })

  it("carries the assistant's own login to a helper of its kind", () => {
    expect(helperStartFor({ kind: 'claude', env: OWN_LOGIN }).env).toEqual(OWN_LOGIN)
  })

  it('stays the bounded Claude helper for an assistant that runs on claude', () => {
    const start = helperStartFor({})
    expect(start.kind).toBe('claude')
    expect(start.args.slice(0, 2)).toEqual(['--model', 'claude-sonnet-5-5'])
    expect(start.env).toBeUndefined()
  })

  it('goes where helper.runner points it, on the login that runner names', () => {
    const helper = loaded(
      v1({
        helper: {
          runner: { kind: 'claude', model: 'claude-haiku-4-5-20251001', env: OWN_LOGIN },
        },
      }),
    ).helper
    const start = helperStartFor({ kind: 'cursor', env: { CURSOR_CONFIG_DIR: '/x' } }, helper)
    expect(start.kind).toBe('claude')
    expect(start.args.slice(0, 2)).toEqual(['--model', 'claude-haiku-4-5-20251001'])
    expect(start.env).toEqual(OWN_LOGIN)
  })

  it('keeps an OpenCode helper interactive and selects its configured model', () => {
    const helper = loaded(
      v1({ helper: { runner: { kind: 'opencode', model: 'opencode/big-pickle' } } }),
    ).helper
    const start = helperStartFor({ kind: 'cursor' }, helper)

    expect(start.kind).toBe('opencode')
    expect(start.args).toEqual(['--standalone', '--auto'])
    expect(start.env).toEqual({ OPENCODE_CONFIG_CONTENT: '{"model":"opencode/big-pickle"}' })
  })

  it("does not hand the assistant's login to a helper of another kind", () => {
    const helper = loaded(v1({ helper: { runner: { kind: 'claude' } } })).helper
    expect(helperStartFor({ kind: 'cursor', env: { X: '1' } }, helper).env).toBeUndefined()
  })
})

describe('the login a task pane starts with', () => {
  it("is the link's own env first", () => {
    expect(loginFor({ A: '1' }, 'claude', { env: OWN_LOGIN })).toEqual({ A: '1' })
  })

  it("is the assistant's own login on the assistant's own kind", () => {
    expect(loginFor(undefined, 'cursor', { kind: 'cursor', env: OWN_LOGIN })).toEqual(OWN_LOGIN)
  })

  it('is nothing on another kind, which takes its session environment', () => {
    expect(loginFor(undefined, 'codex', { kind: 'cursor', env: OWN_LOGIN })).toBeUndefined()
  })

  it('uses the stored OpenCode auth login without a pane environment variable', () => {
    expect(LOGIN_ENV.opencode).toEqual([])
  })
})

describe('every runner kind an install can start', () => {
  it("is the assistant's kind, the task kind, the helper's runner and every link", () => {
    const config = loaded(
      v1({
        agent: { name: 'a', repo: '/r', kind: 'claude' },
        helper: { runner: { kind: 'codex' } },
        taskAgents: {
          byClass: { notes: [{ kind: 'cursor' }, { kind: 'pi' }], code: { kind: 'opencode' } },
        },
      }),
    )
    expect([...runnerKindsOf(config)].sort()).toEqual([
      'claude',
      'codex',
      'cursor',
      'opencode',
      'pi',
    ])
  })

  it('is only claude for an install that names nothing', () => {
    expect([...runnerKindsOf(loaded(v1({ agent: { name: 'a', repo: '/r' } })))]).toEqual([
      'claude',
    ])
  })
})
