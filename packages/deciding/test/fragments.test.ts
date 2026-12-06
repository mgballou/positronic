/**
 * The situational blocks a prompt carries, and only those.
 *
 * The agent repo's commit `d7eaf82e` cut its preamble from 8,027 characters to
 * 2,515 and moved six blocks into `prompts.fragments`. The core did not read
 * the key, so the saving was real but unrealized: every prompt carried the
 * preamble and no agent ever received a block. This is the selection that
 * realizes it.
 *
 * Five of the six blocks say what the work **touches** — records a film, writes
 * a game system, may write a vault page — and only the filer knows that, so the
 * row declares it. The sixth says what **runner** is reading, which the core
 * resolves itself: the codex runner sandboxes writes outside its workspace and
 * the claude runner here does not. And a daemon prompt's kind is itself the
 * statement, so two kinds carry blocks and the rest carry none — several need
 * none, which is the point of the trim.
 */

import { describe, expect, it } from 'vitest'

import { PromptConfig } from '../src/config.js'
import { PROMPT_KINDS, fragmentsFor, promptFor, render } from '../src/prompt.js'

const FILM = 'Encode every film with the encoder the repo names.'
const GAME = 'Read a shipped game before writing a system.'
const SUBJECT = 'Answer from the wiki first, then raw sources.'
const PUBLISHED = 'Put images and video inside the page.'
const SANDBOX = 'If your sandbox refuses the sentinel, open a helper.'

/** The six as one config, in an order that is not alphabetical on purpose. */
const CONFIG = PromptConfig.parse({
  preamble: '',
  skills: {},
  fragments: {
    film: FILM,
    'game-code': GAME,
    'subject-work': SUBJECT,
    'published-page': PUBLISHED,
    'sandboxed-sentinel': SANDBOX,
  },
})

describe('a config with no fragments key at all', () => {
  /**
   * Other installs have one. Nothing may fault and nothing may be invented:
   * every prompt carries exactly what it carried before the key existed.
   */
  it('sends no block, to every kind and every row', () => {
    const bare = PromptConfig.parse({ preamble: '', skills: {} })
    for (const kind of PROMPT_KINDS) {
      expect(fragmentsFor(bare, kind, { agentKind: 'codex', declared: ['film'] })).toEqual({
        keys: [],
        texts: [],
      })
    }
  })
})

describe('a row being briefed', () => {
  it('a row touching no film gets no film block, and a row that does gets it', () => {
    expect(fragmentsFor(CONFIG, 'task-brief', { declared: ['film'] })).toEqual({
      keys: ['film'],
      texts: [FILM],
    })
    expect(fragmentsFor(CONFIG, 'task-brief', {}).keys).toEqual([])
  })

  /** A rule an agent did not read is the failure; a wildcard is not the fix. */
  it('drops a declared key the config has no text for', () => {
    expect(
      fragmentsFor(CONFIG, 'task-brief', { declared: ['published-page', 'vault-page'] }).keys,
    ).toEqual(['published-page'])
  })

  it('adds the sandboxed-sentinel block for a codex runner, and not for a claude one', () => {
    expect(fragmentsFor(CONFIG, 'task-brief', { agentKind: 'codex' }).keys).toEqual([
      'sandboxed-sentinel',
    ])
    expect(fragmentsFor(CONFIG, 'task-brief', { agentKind: 'claude' }).keys).toEqual([])
  })

  it('declares and decides together, with no duplicate', () => {
    const both = fragmentsFor(CONFIG, 'task-brief', {
      agentKind: 'codex',
      declared: ['sandboxed-sentinel', 'film'],
    })
    expect(both.keys).toEqual(['film', 'sandboxed-sentinel'])
  })

  /** The config's own declaration order, so what lands is stable to read. */
  it('emits in the config declaration order, not the row order', () => {
    const picked = fragmentsFor(CONFIG, 'task-brief', { declared: ['game-code', 'film'] })
    expect(picked.texts).toEqual([FILM, GAME])
  })
})

describe('a pane that was already briefed', () => {
  /**
   * `continue-after-limit` and `sentinel-refused` go to the pane that was doing
   * the work. Decision 66: it has had everything since it started, so re-sending
   * a block it already read is the repeated bytes this change exists to remove.
   */
  it('carries none, even for a row that declared some', () => {
    for (const kind of ['continue-after-limit', 'sentinel-refused'] as const) {
      expect(fragmentsFor(CONFIG, kind, { declared: ['film'] }).keys).toEqual([])
    }
  })
})

describe('a prompt to the assistant', () => {
  it('queue-empty carries subject-work, because refilling picks subjects', () => {
    expect(fragmentsFor(CONFIG, 'queue-empty').keys).toEqual(['subject-work'])
  })

  it('build-recap carries published-page, because the recap is the published page', () => {
    expect(fragmentsFor(CONFIG, 'build-recap').keys).toEqual(['published-page'])
  })

  /**
   * The wakes run rows whose briefs carry their own blocks, and a helper's job
   * is mechanical recovery. Several prompts needing none is not a gap; it is
   * the trim.
   */
  it('the wakes and the helpers carry none', () => {
    for (const kind of [
      'midnight-wake',
      'noon-wake',
      'lane-wake',
      'agent-blocked',
      'recover-unknown-state',
    ] as const) {
      expect(fragmentsFor(CONFIG, kind).keys).toEqual([])
    }
  })
})

describe('render carries what was selected', () => {
  it('holds the selected texts beside the preamble it already chose', () => {
    const prompt = render(
      promptFor('task-brief'),
      { task: 'alpha', brief: '/b.md' },
      '',
      null,
      [FILM],
    )
    expect(prompt.fragments).toEqual([FILM])
  })

  it('carries none when none were selected, which is the shape before this change', () => {
    const prompt = render(promptFor('task-brief'), { task: 'alpha', brief: '/b.md' }, '')
    expect(prompt.fragments).toEqual([])
  })
})

describe('taskBriefText', () => {
  it('opens a codex brief with the core sandboxed-git text, and lets a config entry replace it', async () => {
    const { taskBriefText, CORE_FRAGMENTS } = await import('../src/prompt.js')
    expect(taskBriefText('Do the row.', { agentKind: 'codex' })).toBe(`${CORE_FRAGMENTS['sandboxed-git']}\n\nDo the row.`)
    expect(taskBriefText('Do the row.', { agentKind: 'codex' }, { 'sandboxed-git': 'Push with git push origin <branch>.' })).toBe('Push with git push origin <branch>.\n\nDo the row.')
    expect(taskBriefText('Do the row.', { agentKind: 'claude' })).toBe('Do the row.')
  })
})
