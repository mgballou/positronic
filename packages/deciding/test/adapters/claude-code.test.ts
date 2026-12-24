import { describe, expect, it } from 'vitest'

import { CLAUDE_CODE_FIXTURES } from '../../src/adapter-kit/fixtures/claude-code.js'
import { claudeCodeAdapter, claudeCodeWindows } from '../../src/adapters/claude-code.js'
import type { HarnessWindows, UsageRules } from '../../src/adapters/harness.js'
import type { ArmReading } from '../../src/arm.js'
import { instant } from '../../src/primitives.js'
import {
  expectKitPasses,
  fixturesFor,
  NOW,
  recordingLauncher,
  SEPARATE_ROOT,
} from './kit-helpers.js'

const FIXTURES = fixturesFor('claude-code', CLAUDE_CODE_FIXTURES)
const payload = (source: string): string =>
  FIXTURES.find((fixture) => fixture.sourceFile.endsWith(source))?.input.text ?? ''

describe('the Claude Code adapter', () => {
  it('passes every recorded Claude Code screen and status-line payload in the kit', async () => {
    const { launch } = recordingLauncher()
    await expectKitPasses(FIXTURES, claudeCodeAdapter({ configRoot: SEPARATE_ROOT, launch }))
    expect(FIXTURES).toHaveLength(10)
  })

  it('starts on a config root that is not the default, through CLAUDE_CONFIG_DIR', async () => {
    const { launch, launches } = recordingLauncher()
    const adapter = claudeCodeAdapter({ configRoot: SEPARATE_ROOT, launch })
    const started = await adapter.start({ model: 'opus', cwd: '/srv/work', args: ['--effort', 'high'] })

    expect(started).toEqual({ runner: 'claude-code-recorded' })
    expect(launches).toEqual([
      {
        harness: 'claude-code',
        command: 'claude',
        args: ['--model', 'opus', '--effort', 'high'],
        env: { CLAUDE_CONFIG_DIR: SEPARATE_ROOT },
        cwd: '/srv/work',
      },
    ])
  })

  it('uses the harness default when no integration config root is selected', async () => {
    const { launch, launches } = recordingLauncher()
    await claudeCodeAdapter({ launch }).start({ model: 'opus', cwd: '/srv/work', args: [] })
    expect(launches[0]?.env).toEqual({})
  })

  it('refuses a blank explicit integration root', async () => {
    const { launch, launches } = recordingLauncher()
    const adapter = claudeCodeAdapter({ configRoot: ' ', launch })
    await expect(adapter.start({ model: 'opus', cwd: '/srv/work', args: [] })).rejects.toThrow(
      'claude-code needs a config root',
    )
    expect(launches).toEqual([])
  })

  it('discovers the models the integration declares', async () => {
    const { launch } = recordingLauncher()
    const models = [{ id: 'opus', roles: ['task'] }]
    const adapter = claudeCodeAdapter({ configRoot: SEPARATE_ROOT, launch, models })
    if (adapter.discover === undefined) throw new Error('expected declared model discovery')
    expect(await adapter.discover({ now: NOW })).toEqual(models)
  })

  it('leaves discovery to the lane when no model list is configured', () => {
    const { launch } = recordingLauncher()
    const adapter = claudeCodeAdapter({ configRoot: SEPARATE_ROOT, launch })
    expect(adapter.discover).toBeUndefined()
  })
})

describe('Claude Code usage, through the rules it is given', () => {
  const asked: HarnessWindows[] = []
  const reading: ArmReading = {
    unit: 'percent',
    spent: 13,
    quota: 100,
    windowStartedAt: instant(1_788_571_800_000),
    nextResetAt: instant(1_788_589_800_000),
    readAt: NOW,
    source: 'rules',
  }
  const rules: UsageRules = {
    reading: (windows) => {
      asked.push(windows)
      return reading
    },
  }
  const { launch } = recordingLauncher()
  const adapter = claudeCodeAdapter({ configRoot: SEPARATE_ROOT, launch, usageRules: rules })

  it('hands a live payload’s windows to the rules and returns their reading', () => {
    expect(adapter.usage(payload('wE8-p1.json'), { now: NOW })).toBe(reading)
    expect(asked.at(-1)).toEqual({
      harness: 'claude-code',
      live: true,
      fiveHour: { percent: 13, resetAt: 1_788_589_800_000 },
      week: { percent: 6, resetAt: 1_788_858_000_000 },
      source: 'claude-code status-line payload',
    })
  })

  it('never asks the rules about an idle pane’s repaint', () => {
    const before = asked.length
    expect(adapter.usage(payload('wDT-p1.json'), { now: NOW })).toBeNull()
    expect(asked).toHaveLength(before)
  })

  it('reads text that is not a payload as no windows', () => {
    expect(claudeCodeWindows('5h 92% →9:00pm')).toBeNull()
    expect(claudeCodeWindows('{"rate_limits": 3}')).toBeNull()
  })
})

describe('a Claude pane waiting on its own background command', () => {
  const RULE = '─'.repeat(75)
  const screen = (footer: string, transcript: readonly string[] = [], below: readonly string[] = []): string =>
    [
      '⏺ The full check is running in the background.',
      ...transcript,
      '',
      RULE,
      '❯ ',
      RULE,
      '    a status line ┃ Opus 5 ┃ a-branch',
      footer,
      ...below,
      '',
    ].join('\n')
  const read = (text: string): string | null =>
    claudeCodeAdapter({ configRoot: SEPARATE_ROOT, launch: recordingLauncher().launch }).backgroundCommand?.(text) ?? null

  it.each([
    '  ⏵⏵ auto mode on · 1 shell · ↓ to manage',
    '  ⏵⏵ auto mode on · 2 shells · ↓ to manage',
    '  ⏵⏵ auto mode on · PR #12 · 1 shell · ↓ to manage',
    '  ⏵⏵ auto mode on · 2 background tasks · ↓ to manage',
    '  ⏵⏵ auto mode on · 1 shell, 1 monitor · ↓ to manage',
    '  ⏵⏵ auto mode on · 1 monitor · ↓ to manage',
    '  ⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage',
  ])('is read from the footer %s', (footer) => {
    expect(read(screen(footer))).toBe(footer.trim())
  })

  it('is still read when a list of agents is painted under the footer', () => {
    const footer = '  ⏵⏵ auto mode on · 1 shell · ↓ to manage'
    expect(read(screen(footer, [], ['  ◯ reviewer  waiting on 1 shell']))).toBe(footer.trim())
  })

  it.each([
    '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · PR #12',
    '',
  ])('is not seen under the footer %s', (footer) => {
    expect(read(screen(footer))).toBeNull()
  })

  it('is not read from a footer the transcript quotes above the input box', () => {
    const quoted = '  ⎿  ⏵⏵ auto mode on · 1 shell · ↓ to manage'
    const own = '  ⏵⏵ auto mode on (shift+tab to cycle)'
    expect(read(screen(own, [quoted, '  ⏵⏵ auto mode on · 2 shells · ↓ to manage']))).toBeNull()
  })
})
