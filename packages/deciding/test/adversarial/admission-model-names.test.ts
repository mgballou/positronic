/**
 * Adversarial: `whyModelCannotRun` decided by a case-sensitive `startsWith`
 * against two prefixes. A model name the runner cannot serve that did not
 * begin with exactly `claude-` or `gpt-` passed; a local model whose name does
 * begin with `gpt-` was refused off the runner that serves it.
 */

import { describe, expect, it } from 'vitest'

import { whyModelCannotRun } from '../../src/index.js'

describe('names the prefix table misses', () => {
  it('refuses a Claude CLI alias on Codex', () => {
    expect(whyModelCannotRun({ kind: 'codex', model: 'opus' })).not.toBeNull()
  })

  it('refuses a Claude model spelled with a capital on Codex', () => {
    expect(whyModelCannotRun({ kind: 'codex', model: 'Claude-Opus-5' })).not.toBeNull()
  })

  it('refuses an OpenAI o-series model on Claude', () => {
    expect(whyModelCannotRun({ kind: 'claude', model: 'o4-mini' })).not.toBeNull()
  })
})

describe('names the prefix table catches wrongly', () => {
  it('admits gpt-oss served by Ollama on pi', () => {
    expect(whyModelCannotRun({ kind: 'pi', model: 'gpt-oss:20b' })).toBeNull()
  })

  it('still refuses the names it always did, and the ones that look like them', () => {
    expect(whyModelCannotRun({ kind: 'codex', model: 'claude-opus-5' })).not.toBeNull()
    expect(whyModelCannotRun({ kind: 'claude', model: 'gpt-6-luna' })).not.toBeNull()
    expect(whyModelCannotRun({ kind: 'claude', model: 'GPT-5' })).not.toBeNull()
    expect(whyModelCannotRun({ kind: 'codex', model: 'sonnet[1m]' })).not.toBeNull()
    expect(whyModelCannotRun({ kind: 'claude', model: 'o3' })).not.toBeNull()
  })

  it('leaves alone a name that only begins like a family', () => {
    for (const model of ['opus-local:7b', 'ollama/gpt-oss', 'omni-9b', 'qwen3:8b']) {
      expect(whyModelCannotRun({ kind: 'pi', model })).toBeNull()
    }
    expect(
      whyModelCannotRun({ kind: 'claude', model: 'o4-mini', envFile: '/x.zsh' }),
    ).toBeNull()
  })
})
