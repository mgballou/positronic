/**
 * **The known-answer table.** One row per screen a harness has shown and
 * somebody recorded. A row names what the screen is and, for a dialog, the one
 * answer that keeps what the person set. A screen with no row is not guessed
 * at: it is a `dialog` or `unknown`, and the pane stops with the screen kept.
 *
 * Rows are tried in order; the first whose `when` matches the lowest rows wins.
 */

import type { HarnessAdapterName } from '../adapters/harness.js'
import type { ScreenClass } from './types.js'

export type KnownAnswer =
  /** Move the caret to the row whose label matches, then Enter. */
  | { readonly choose: RegExp; readonly why: string }
  /** Press these keys. */
  | { readonly keys: readonly string[]; readonly why: string }

export type ScreenRule = {
  readonly id: string
  readonly class: Exclude<ScreenClass, 'ready' | 'refusal' | 'unknown'>
  readonly when: RegExp
  /** `menu` needs the adapter to read a live numbered menu; `footer` a key hint with no numbers. */
  readonly live: 'menu' | 'footer'
  /** `null` is a screen the table names but never answers. */
  readonly answer: KnownAnswer | null
  /** What a `trust` screen asks to trust: the folder, or a project's hooks. */
  readonly trusts?: 'folder' | 'hooks'
  /** Keys that close a usage-limit menu once a reading shows room. */
  readonly release?: readonly string[]
  /** The first group is the time the pane says it resumes. */
  readonly retryFace?: RegExp
  readonly source: string
}

const CLAUDE_CODE_RULES: readonly ScreenRule[] = [
  {
    id: 'claude-code/usage-limit-menu',
    class: 'usage-limit',
    when: /\/rate-limit-options|stop and wait for limit to reset/i,
    live: 'menu',
    answer: null,
    // Escape closes the menu without picking an option (`dismiss.test.ts`).
    release: ['esc'],
    retryFace: /continue automatically at (.+?)\s*$/im,
    source: 'assistant-core/packages/harness/test/dismiss.test.ts',
  },
  {
    id: 'claude-code/trust-folder',
    class: 'trust',
    when: /Do you trust the files in this folder\?/,
    live: 'menu',
    answer: null,
    trusts: 'folder',
    source: 'assistant-core/packages/harness/test/pane-block.test.ts',
  },
  {
    id: 'claude-code/auto-mode-notice',
    class: 'dialog',
    when: /auto mode[\s\S]*Enter to continue · Esc to cancel/i,
    live: 'footer',
    answer: {
      keys: ['enter'],
      why: 'the notice says "Nothing breaks"; Enter is the continue it offers',
    },
    source: 'assistant-core/packages/harness/test/pane-text.test.ts',
  },
]

const CODEX_RULES: readonly ScreenRule[] = [
  {
    id: 'codex/update-menu',
    class: 'update',
    when: /Update available!/,
    live: 'menu',
    // "Update now" runs `brew upgrade` under the other panes; "Skip" asks again next start.
    answer: { choose: /^Skip until next version$/, why: 'skip this release; never upgrade under a running lane' },
    source: 'assistant/docs/debts.md',
  },
  {
    id: 'codex/model-switch',
    class: 'dialog',
    when: /Switch to \S+ for lower credit usage\?/,
    live: 'menu',
    // The third row also writes "never show again" into the config; this changes nothing.
    answer: { choose: /^Keep current model$/, why: 'keep the model the person set, as the 13 September ruling says' },
    source: 'assistant/vault/wiki/assets/2026-09-13-codex-idle-postmortem/postmortem.html',
  },
  {
    id: 'codex/hook-trust',
    class: 'trust',
    when: /Do you trust them\?/,
    live: 'menu',
    answer: null,
    trusts: 'hooks',
    source: 'assistant-core/packages/harness/test/pane-screen.test.ts',
  },
]

export const SCREEN_RULES: Readonly<Record<HarnessAdapterName, readonly ScreenRule[]>> = {
  'claude-code': CLAUDE_CODE_RULES,
  codex: CODEX_RULES,
  cursor: [],
  copilot: [],
  opencode: [],
  pi: [],
  agy: [],
}

export type ReadyPrompt = {
  /** How many of the lowest non-blank rows the prompt and its status rows fill. */
  readonly rows: number
  readonly when: RegExp
  readonly source: string
}

/**
 * **What a ready pane shows at its foot: the harness's own input row**, with only
 * its status rows under it. Ready is read from this, never from a screen no row
 * explains; a screen without it is `unknown` and stops (spec/day-14.md). A
 * harness with no recorded input row has `null` and is never ready.
 */
export const READY_PROMPTS: Readonly<Record<HarnessAdapterName, ReadyPrompt | null>> = {
  'claude-code': {
    rows: 5,
    // The input row, boxed or between rules, then the rule under it.
    when: /^[│\s]*[>❯](?!\s*\d{1,2}\.\s).*\n[╰─\s]*─/m,
    source: 'assistant-core/packages/harness/test/pane-screen.test.ts',
  },
  codex: {
    rows: 2,
    // The composer, then the model and context line as the lowest row.
    when: /^›(?!\s*\d{1,2}\.\s).*\n.*\d+% left\s*$/,
    source: 'assistant-core/packages/harness/test/pane-screen.test.ts',
  },
  cursor: null,
  copilot: null,
  opencode: null,
  pi: null,
  agy: null,
}

export const ruleNamed = (id: string): ScreenRule | undefined =>
  Object.values(SCREEN_RULES)
    .flat()
    .find((rule) => rule.id === id)
