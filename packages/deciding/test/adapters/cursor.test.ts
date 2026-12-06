import { describe, expect, it } from 'vitest'

import { CURSOR_FIXTURES, CURSOR_MODELS_OUTPUT } from '../../src/adapter-kit/fixtures/cursor.js'
import { cursorAdapter, cursorModelIds } from '../../src/adapters/cursor.js'
import {
  fixturesFor,
  kitVerdict,
  NOW,
  recordingLauncher,
  SEPARATE_ROOT,
} from './kit-helpers.js'

const adapter = (listModels?: () => Promise<string>) =>
  cursorAdapter({
    configRoot: SEPARATE_ROOT,
    launch: recordingLauncher().launch,
    models: [
      { id: 'gpt-5.3-codex', roles: ['task'] },
      { id: 'grok-4.7-low-fast', roles: ['helper'] },
      { id: 'gpt-5.3', roles: ['task'] },
    ],
    ...(listModels === undefined ? {} : { listModels }),
  })

describe('the Cursor adapter', () => {
  it('replays every recorded Cursor screen in the kit', async () => {
    expect(await kitVerdict('cursor', fixturesFor('cursor', CURSOR_FIXTURES), adapter())).toEqual({
      kind: 'pass',
      replayed: 1,
    })
  })

  it('starts on a config root that is not the default, through CURSOR_CONFIG_DIR', async () => {
    const { launch, launches } = recordingLauncher()
    await cursorAdapter({ configRoot: SEPARATE_ROOT, launch }).start({
      model: 'gpt-5.3-codex',
      cwd: '/srv/work',
      args: [],
    })
    expect(launches).toEqual([
      {
        harness: 'cursor',
        command: 'agent',
        args: ['--force', '--model', 'gpt-5.3-codex'],
        env: { CURSOR_CONFIG_DIR: SEPARATE_ROOT },
        cwd: '/srv/work',
      },
    ])
  })

  it('reads every model row of the recorded list, zero-width spaces and all', () => {
    const ids = cursorModelIds(CURSOR_MODELS_OUTPUT)
    expect(ids.size).toBe(233)
    expect(ids.has('auto')).toBe(true)
    expect(ids.has('grok-4.7-low-fast')).toBe(true)
    expect(ids.has('Available')).toBe(false)
  })

  it('blocks a declared model the account does not list, even when a listed id starts with it', async () => {
    const cursor = adapter(async () => CURSOR_MODELS_OUTPUT)
    if (cursor.discover === undefined) throw new Error('expected Cursor discovery')
    const found = await cursor.discover({ now: NOW })
    expect(found).toEqual([
      { id: 'gpt-5.3-codex', roles: ['task'] },
      { id: 'grok-4.7-low-fast', roles: ['helper'] },
      { id: 'gpt-5.3', roles: ['task'], blocked: true },
    ])
  })

  it('reads no screen as ready and no usage', () => {
    expect(adapter().readiness('│ ❯ 1. Yes\n│   2. No')).toEqual({
      kind: 'unreadable',
      detail: 'cursor: no recorded screen for this harness reads this yet',
    })
    expect(adapter().usage('anything', { now: NOW })).toBeNull()
  })
})
