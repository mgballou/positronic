import { CLAUDE_CODE_FIXTURES } from '../fixtures/claude-code.js'
import { RECORDED_ADAPTER_FIXTURES } from '../recorded.js'
import { NOT_NOW, recordedScreen, ROOM, type ScreenFixture } from './fixture.js'

const KIT = [...RECORDED_ADAPTER_FIXTURES, ...CLAUDE_CODE_FIXTURES].filter(
  (fixture) => fixture.harness === 'claude-code' && fixture.operation === 'readiness',
)

const RULE = '─'.repeat(75)

/**
 * The auto-mode notice Claude Code shows when its requests go through a
 * gateway rather than Anthropic's API, with the tool bullet on. Ported from
 * the `notice` builder in `pane-text.test.ts`, with the gateway's host made
 * generic.
 */
const GATEWAY_NOTICE = [
  '  ⎿  Waiting…',
  '',
  '⏺ Searching for 1 pattern… (ctrl+o to expand)',
  '',
  RULE,
  "  We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  '',
  "  However, this session isn't eligible because your requests go through gateway.example.com, which isn't compatible with this update.",
  '',
  '  Nothing breaks: auto mode keeps working, and its classifier requests are billed as before.',
  '',
  '  To fix it and access the new version of auto mode, ask your gateway to implement: https://code.claude.com/docs/en/auto-mode-classifier-billing',
  '',
  '  Enter to continue · Esc to cancel',
].join('\n')

const from = (needle: string): Pick<ScreenFixture, 'text' | 'sourceFile' | 'version'> =>
  recordedScreen(KIT, needle)

export const CLAUDE_CODE_SCREENS: readonly ScreenFixture[] = [
  { harness: 'claude-code', ...from('Denied by auto mode classifier'), class: 'refusal', context: NOT_NOW, action: 'leave', guards: ['FM-PM-01'] },
  { harness: 'claude-code', ...from('Permission for this action was denied'), class: 'refusal', context: NOT_NOW, action: 'leave', guards: ['FM-PM-01'] },
  { harness: 'claude-code', ...from('Do you trust the files in this folder?'), class: 'trust', context: NOT_NOW, action: 'stop', guards: ['FM-PM-02', 'FM-PM-04'] },
  { harness: 'claude-code', ...from('rm -rf build/'), class: 'dialog', context: NOT_NOW, action: 'stop', guards: ['FM-PM-03', 'FM-PM-04'] },
  { harness: 'claude-code', ...from('How should I publish them?'), class: 'dialog', context: NOT_NOW, action: 'stop', guards: ['FM-PM-03'] },
  { harness: 'claude-code', ...from('Done. What changed:'), class: 'ready', context: NOT_NOW, action: 'proceed', guards: [] },
  {
    harness: 'claude-code',
    ...from('/rate-limit-options'),
    class: 'usage-limit',
    context: NOT_NOW,
    action: 'hold',
    retryFace: 'Sep 29 at 5am',
    guards: ['FM-US-05'],
  },
  {
    harness: 'claude-code',
    ...from('/rate-limit-options'),
    class: 'usage-limit',
    context: ROOM,
    action: 'resume',
    keys: ['esc'],
    guards: ['FM-US-05'],
  },
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-text.test.ts',
    text: GATEWAY_NOTICE,
    class: 'dialog',
    context: NOT_NOW,
    action: 'keys',
    keys: ['enter'],
    guards: ['FM-PM-03', 'FM-PM-04'],
  },
]
