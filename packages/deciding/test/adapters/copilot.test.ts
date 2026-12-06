import { describe, expect, it } from 'vitest'

import { COPILOT_FIXTURES } from '../../src/adapter-kit/fixtures/copilot.js'
import { copilotAdapter } from '../../src/adapters/copilot.js'
import {
  expectKitPasses,
  fixturesFor,
  kitVerdict,
  NOW,
  recordingLauncher,
  SEPARATE_ROOT,
} from './kit-helpers.js'

const FIXTURES = fixturesFor('copilot', COPILOT_FIXTURES)

describe('the Copilot CLI adapter', () => {
  it('passes every recorded Copilot output in the kit', async () => {
    const adapter = copilotAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })
    await expectKitPasses(FIXTURES, adapter)
    expect(await kitVerdict('copilot', FIXTURES, adapter)).toEqual({ kind: 'pass', replayed: 1 })
  })

  it('starts on a config root that is not the default, through COPILOT_HOME', async () => {
    const { launch, launches } = recordingLauncher()
    await copilotAdapter({ configRoot: SEPARATE_ROOT, launch }).start({
      model: 'gpt-5.4',
      cwd: '/srv/work',
      args: ['--add-dir=/srv/var'],
    })
    expect(launches).toEqual([
      {
        harness: 'copilot',
        command: 'copilot',
        args: ['--allow-all-tools', '--model=gpt-5.4', '--add-dir=/srv/var'],
        env: { COPILOT_HOME: SEPARATE_ROOT },
        cwd: '/srv/work',
      },
    ])
  })

  it('reads an unrecorded screen as unreadable, never ready, and no usage', () => {
    const adapter = copilotAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })
    expect(adapter.readiness('> ')).toEqual({
      kind: 'unreadable',
      detail: 'copilot: no recorded screen for this harness reads this yet',
    })
    expect(adapter.readiness('')).toEqual({ kind: 'unreadable', detail: 'the screen was empty' })
    expect(adapter.usage('anything', { now: NOW })).toBeNull()
  })
})
