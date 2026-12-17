import { CODEX_FIXTURES } from '../fixtures/codex.js'
import { RECORDED_ADAPTER_FIXTURES } from '../recorded.js'
import { NOT_NOW, recordedScreen, ROOM, type ScreenFixture } from './fixture.js'

const KIT = [...RECORDED_ADAPTER_FIXTURES, ...CODEX_FIXTURES].filter(
  (fixture) => fixture.harness === 'codex' && fixture.operation === 'readiness',
)

/**
 * Codex's "Update available" menu, 19 September 2026, 12:13 AM, on a freshly
 * started pane. Ported verbatim from the block in `assistant/docs/debts.md`
 * (A Codex version prompt can block a pane before it reads a byte).
 */
const UPDATE_MENU = [
  '✨ Update available! 0.154.0 -> 0.155.0',
  '› 1. Update now (runs `brew upgrade --cask codex`)',
  '  2. Skip',
  '  3. Skip until next version',
].join('\n')

/**
 * The model-switch dialog a Codex pane sat on from 12:46 AM on 13 September.
 * Ported verbatim from the blockquote in the postmortem page; the caret starts
 * on "Switch", as the page says.
 */
const MODEL_SWITCH = [
  'Approaching rate limits',
  '  Switch to gpt-5.6-luna for lower credit usage?',
  '› 1. Switch to gpt-5.6-luna',
  '  2. Keep current model',
  '  3. Keep current model (never show again)',
].join('\n')

const from = (needle: string): Pick<ScreenFixture, 'text' | 'sourceFile' | 'version'> =>
  recordedScreen(KIT, needle)

export const CODEX_SCREENS: readonly ScreenFixture[] = [
  {
    harness: 'codex',
    version: 'not-recorded',
    sourceFile: 'assistant/docs/debts.md',
    text: UPDATE_MENU,
    class: 'update',
    context: NOT_NOW,
    action: 'keys',
    keys: ['down', 'down', 'enter'],
    guards: ['FM-PM-03'],
  },
  {
    harness: 'codex',
    version: 'not-recorded',
    sourceFile: 'assistant/vault/wiki/assets/2026-09-13-codex-idle-postmortem/postmortem.html',
    text: MODEL_SWITCH,
    class: 'dialog',
    context: NOT_NOW,
    action: 'keys',
    keys: ['down', 'enter'],
    guards: ['FM-PM-03'],
  },
  { harness: 'codex', ...from('Would you like to run the following command?'), class: 'dialog', context: NOT_NOW, action: 'stop', guards: ['FM-PM-03', 'FM-PM-04'] },
  { harness: 'codex', ...from('Do you trust them?'), class: 'trust', context: NOT_NOW, action: 'stop', guards: ['FM-PM-02', 'FM-PM-04'] },
  { harness: 'codex', ...from('• Done reading the brief'), class: 'ready', context: NOT_NOW, action: 'proceed', guards: [] },
  { harness: 'codex', ...from('try again at 5:10 AM'), class: 'usage-limit', context: NOT_NOW, action: 'hold', retryFace: '5:10 AM', guards: ['FM-US-05'] },
  { harness: 'codex', ...from('try again at 5:10 AM'), class: 'usage-limit', context: ROOM, action: 'resume', keys: [], guards: ['FM-US-05'] },
  { harness: 'codex', ...from('Oct 5th, 3:00 PM'), class: 'usage-limit', context: NOT_NOW, action: 'hold', retryFace: 'Oct 5th, 3:00 PM', guards: ['FM-US-05'] },
]
