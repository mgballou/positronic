/** Helper names preserve the subject and isolate concurrent runs/questions. */

import { describe, expect, it } from 'vitest'

import {
  AGENT_NAME_MAX,
  helperArgsFor,
  helperName,
  helperSlugFor,
  standingStartFor,
} from '../src/helper.js'
import { agentName } from '../src/primitives.js'

const ATLAS = agentName('atlas')
const HERDR_RULE = /^[a-z][a-z0-9_-]{0,31}$/

describe('the name a helper gets', () => {
  it('is the assistant, then helper, then what it is for', () => {
    expect(helperName(ATLAS, 'alpha')).toBe('atlas-helper-alpha')
  })

  /** §12.5 — the core may not know the assistant's name, so it derives one. */
  it('derives from whatever the config supplied', () => {
    expect(helperName(agentName('scratch'), 'alpha')).toBe('scratch-helper-alpha')
  })

  it('always satisfies herdr rule', () => {
    const slugs = [
      'alpha',
      'recover-unknown-state',
      'research-hades-boon-balance',
      'a',
      'Some Task With Spaces',
      'weird!!chars@@here',
    ]
    for (const s of slugs) {
      expect(helperName(ATLAS, s), s).toMatch(HERDR_RULE)
      expect(helperName(ATLAS, s).length, s).toBeLessThanOrEqual(AGENT_NAME_MAX)
    }
  })

  /**
   * `atlas` plus `-helper-` is thirteen characters and leaves nineteen, so a
   * trim is unavoidable. Cutting at a separator is what keeps the common case
   * readable: `atlas-helper-recover-unknown` rather than `atlas-helper-recover-unknown-sta`.
   */
  it('trims a long slug at a separator rather than mid-word', () => {
    expect(helperName(ATLAS, 'recover-unknown-state')).toBe('atlas-helper-recover-unknown')
  })

  it('trims a long slug with no separator rather than refusing it', () => {
    const name = helperName(ATLAS, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(name).toMatch(HERDR_RULE)
    expect(name.length).toBe(AGENT_NAME_MAX)
  })

  it('never ends on a dangling separator', () => {
    for (const s of ['recover-unknown-state', 'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p']) {
      expect(helperName(ATLAS, s).endsWith('-'), s).toBe(false)
    }
  })

  /**
   * Two escalations about the same thing want the same helper. herdr refusing
   * the second start as a name already taken is the correct answer, because the
   * first pane is still there and still the right one to ask.
   */
  it('is stable, so the same subject reuses the same pane', () => {
    expect(helperName(ATLAS, 'alpha')).toBe(helperName(ATLAS, 'alpha'))
  })

  /**
   * An assistant name too long for the infix still gets a helper, under a name
   * of its own. Handing back the assistant's name would aim the helper at the
   * chat pane.
   */
  it('names a helper apart from the assistant when there is no room for a suffix', () => {
    const long = agentName('a'.repeat(30))
    const name = helperName(long, 'alpha')
    expect(name).not.toBe(long)
    expect(String(name)).toMatch(HERDR_RULE)
    expect(name.length).toBeLessThanOrEqual(AGENT_NAME_MAX)
  })
})

describe('what a helper is opened about', () => {
  it('is the outstanding task when there is one', () => {
    expect(helperSlugFor('recover-unknown-state', 'alpha')).toBe('alpha')
  })

  /** An escalation with no outstanding work is still about something. */
  it('is the prompt when there is no task', () => {
    expect(helperSlugFor('recover-unknown-state', null)).toBe('recover-unknown-state')
  })
})

describe('Claude helper settings', () => {
  it('disable prompting inline for helpers while preserving the interactive run pane', () => {
    const helperArgs = helperArgsFor()
    const settingsIndex = helperArgs.indexOf('--settings')
    expect(settingsIndex).toBeGreaterThanOrEqual(0)
    expect(JSON.parse(helperArgs[settingsIndex + 1]!)).toEqual({
      env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' },
      permissions: { denyInsteadOfPrompting: true },
    })

    const runPaneArgs = standingStartFor({ kind: 'claude' }).args
    expect(runPaneArgs.join(' ')).not.toContain('denyInsteadOfPrompting')
    expect(runPaneArgs).not.toContain('--settings')
  })
})

describe('scoped helper names', () => {
  it('separates runs and question kinds about the same task', () => {
    const names = [
      'night-one:loop-stalled',
      'night-two:loop-stalled',
      'night-one:agent-blocked',
    ].map((scope) => helperName(ATLAS, 'alpha', scope))
    expect(new Set(names).size).toBe(3)
    for (const name of names) expect(name).toMatch(HERDR_RULE)
  })
})

describe('what the standing session starts on', () => {
  it('is claude with no arguments when the config names nothing', () => {
    expect(standingStartFor({})).toEqual({ kind: 'claude', args: [] })
  })

  it("takes the assistant's model and effort as the runner's own flags", () => {
    expect(standingStartFor({ model: 'claude-opus-5-5', effort: 'high' })).toEqual({
      kind: 'claude',
      args: ['--model', 'claude-opus-5-5', '--effort', 'high'],
    })
  })

  it("runs on the assistant's kind and login, never on a Claude default", () => {
    const codex = standingStartFor(
      { kind: 'codex', model: 'gpt-6-luna', env: { CODEX_HOME: '/x' } },
      '/repo',
    )
    expect(codex.kind).toBe('codex')
    expect(codex.args).toContain('gpt-6-luna')
    expect(codex.env).toEqual({ CODEX_HOME: '/x' })
  })
})
