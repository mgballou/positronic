import { describe, expect, it } from 'vitest'

import { PI_FIXTURES } from '../../src/adapter-kit/fixtures/pi.js'
import { PI_GAP, piAdapter } from '../../src/adapters/pi.js'
import {
  fixturesFor,
  kitVerdict,
  NOW,
  recordingLauncher,
  SEPARATE_ROOT,
} from './kit-helpers.js'

const adapter = () => piAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch })

describe('the Pi adapter, a stub until Pi is recorded', () => {
  it('fails the kit, because Pi is not installed where screens are recorded', async () => {
    expect(await kitVerdict('pi', fixturesFor('pi', PI_FIXTURES), adapter())).toEqual({
      kind: 'fail',
      reason: 'no recorded fixtures for pi',
    })
  })

  it('names the gap on every screen, so no Pi pane reads as ready', () => {
    expect(adapter().readiness('anything')).toEqual({ kind: 'unreadable', detail: PI_GAP })
    expect(adapter().usage('anything', { now: NOW })).toBeNull()
  })

  it('starts on a config root that is not the default, through PI_CODING_AGENT_DIR', async () => {
    const { launch, launches } = recordingLauncher()
    await piAdapter({ configRoot: SEPARATE_ROOT, launch }).start({
      model: 'qwen3:8b',
      cwd: '/srv/work',
      args: [],
    })
    expect(launches).toEqual([
      {
        harness: 'pi',
        command: 'pi',
        args: ['--provider', 'ollama', '--model', 'qwen3:8b', '--no-context-files'],
        env: { PI_CODING_AGENT_DIR: SEPARATE_ROOT },
        cwd: '/srv/work',
      },
    ])
  })
})
