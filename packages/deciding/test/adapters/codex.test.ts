import { describe, expect, it } from 'vitest'

import { CODEX_FIXTURES } from '../../src/adapter-kit/fixtures/codex.js'
import { codexAdapter } from '../../src/adapters/codex.js'
import {
  expectKitPasses,
  fixturesFor,
  NOW,
  recordingLauncher,
  SEPARATE_ROOT,
} from './kit-helpers.js'

const FIXTURES = fixturesFor('codex', CODEX_FIXTURES)

describe('the Codex adapter', () => {
  it('passes every recorded Codex screen in the kit', async () => {
    const { launch } = recordingLauncher()
    await expectKitPasses(FIXTURES, codexAdapter({ configRoot: SEPARATE_ROOT, launch }))
    expect(FIXTURES).toHaveLength(7)
  })

  it('starts on a config root that is not the default, through CODEX_HOME', async () => {
    const { launch, launches } = recordingLauncher()
    const adapter = codexAdapter({ configRoot: SEPARATE_ROOT, launch })
    await adapter.start({ model: 'gpt-6-luna', cwd: '/srv/work', args: ['--add-dir', '/srv/var'] })

    expect(launches).toEqual([
      {
        harness: 'codex',
        command: 'codex',
        args: ['--approve-for-me', '-m', 'gpt-6-luna', '--add-dir', '/srv/var'],
        env: { CODEX_HOME: SEPARATE_ROOT },
        cwd: '/srv/work',
      },
    ])
  })

  it('reads no usage off its pane', () => {
    const { launch } = recordingLauncher()
    const adapter = codexAdapter({ configRoot: SEPARATE_ROOT, launch })
    expect(adapter.usage('  gpt-6-luna medium · 82% left', { now: NOW })).toBeNull()
  })
})
