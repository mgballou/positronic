import { describe, expect, it } from 'vitest'

import { OPENCODE_FIXTURES } from '../../src/adapter-kit/fixtures/opencode.js'
import { opencodeAdapter } from '../../src/adapters/opencode.js'
import {
  expectKitPasses,
  fixturesFor,
  kitVerdict,
  NOW,
  recordingLauncher,
  SEPARATE_ROOT,
} from './kit-helpers.js'

const FIXTURES = fixturesFor('opencode', OPENCODE_FIXTURES)

describe('the OpenCode adapter', () => {
  it('passes every recorded OpenCode output in the kit', async () => {
    const adapter = opencodeAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })
    await expectKitPasses(FIXTURES, adapter)
    expect(await kitVerdict('opencode', FIXTURES, adapter)).toEqual({ kind: 'pass', replayed: 2 })
  })

  it('starts on a config root that is not the default, with the model in its inline config', async () => {
    const { launch, launches } = recordingLauncher()
    await opencodeAdapter({ configRoot: SEPARATE_ROOT, launch }).start({
      model: 'opencode/big-pickle',
      cwd: '/srv/work',
      args: [],
    })
    expect(launches).toEqual([
      {
        harness: 'opencode',
        command: 'opencode',
        args: ['--standalone', '--auto'],
        env: {
          OPENCODE_CONFIG_CONTENT: '{"model":"opencode/big-pickle"}',
          OPENCODE_CONFIG_DIR: SEPARATE_ROOT,
        },
        cwd: '/srv/work',
      },
    ])
  })

  it('reads the newest line: a refusal under an old start failure is the refusal', () => {
    const adapter = opencodeAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })
    const failure = FIXTURES[0]?.input.text ?? ''
    expect(adapter.readiness(`${failure}\nPermission denied: shell`)).toEqual({ kind: 'refusal' })
    expect(adapter.usage('anything', { now: NOW })).toBeNull()
  })
})
