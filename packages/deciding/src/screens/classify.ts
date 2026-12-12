/**
 * **Which of seven things a pane is showing**, decided per adapter.
 *
 * The adapter's own `readiness` reads first, because it holds the harness's
 * markers and knows a live menu from a numbered summary. The table in
 * `rules.ts` then names the menu or notice, matched only against the lowest
 * menu's own rows so an earlier menu never names the live one. Ready needs
 * the harness's input row at the foot (`READY_PROMPTS`); a quiet screen
 * without it is `unknown`, never ready. A harness with no recorded input row
 * (Cursor, Copilot, OpenCode, Pi: no pane screen recorded) classifies
 * everything `unknown`, so no screen of theirs reads as safe.
 */

import { HARNESS_ADAPTERS } from '../adapters/registry.js'
import type { HarnessAdapterName } from '../adapters/harness.js'
import type { AdapterReadiness } from '../integration-adapter.js'
import { lowestRows, menuOf } from './menu.js'
import { READY_PROMPTS, SCREEN_RULES } from './rules.js'
import type { ClassifiedScreen } from './types.js'

/** Reading never starts anything: this launcher is not called. */
const NO_LAUNCH = async (): Promise<never> => {
  throw new Error('a screen reader starts nothing')
}

const readWith = (harness: HarnessAdapterName, text: string): AdapterReadiness =>
  HARNESS_ADAPTERS[harness]({ configRoot: 'screen-reader', launch: NO_LAUNCH }).readiness(text)

const readyAtFoot = (harness: HarnessAdapterName, text: string): boolean => {
  const prompt = READY_PROMPTS[harness]
  if (prompt === null) return false
  const foot = lowestRows(text).split('\n').slice(-prompt.rows).join('\n')
  return prompt.when.test(foot)
}

/** The reset on the limit line above a menu that names none itself, read as the adapter reads that line alone. */
const faceAbove = (harness: HarnessAdapterName, above: string): string | null => {
  const read = readWith(harness, above)
  return read.kind === 'usage-limit' ? read.retryFace : null
}

export const classifyScreen = (harness: HarnessAdapterName, text: string): ClassifiedScreen => {
  const read = readWith(harness, text)
  const base = { harness, screen: text, asked: null, retryFace: null, rule: 'adapter' }
  if (read.kind === 'unreadable') return { ...base, class: 'unknown', detail: read.detail }
  if (read.kind === 'refusal') return { ...base, class: 'refusal', detail: read.detail ?? 'a step was refused' }
  if (read.kind === 'usage-limit') {
    return { ...base, class: 'usage-limit', retryFace: read.retryFace, detail: 'the usage limit is hit' }
  }
  if (read.kind === 'choice') {
    const menu = menuOf(text)
    if (menu === null) {
      return { ...base, class: 'dialog', detail: `${String(read.options)} options that are not one menu` }
    }
    const asked = { ...base, asked: menu.asked }
    const rule = SCREEN_RULES[harness].find((candidate) => candidate.live === 'menu' && candidate.when.test(menu.block))
    if (rule !== undefined) {
      const named = rule.retryFace?.exec(menu.block)?.[1] ?? null
      const retryFace = named ?? (rule.class === 'usage-limit' ? faceAbove(harness, menu.above) : null)
      return { ...asked, class: rule.class, rule: rule.id, retryFace, detail: rule.id }
    }
    const question = menu.question ?? 'no question above its options'
    return { ...asked, class: 'dialog', detail: `${String(menu.rows.length)} options: ${question}` }
  }
  if (readyAtFoot(harness, text)) return { ...base, class: 'ready', detail: 'nothing waits for a key' }
  const low = lowestRows(text)
  const rule = SCREEN_RULES[harness].find((candidate) => candidate.live === 'footer' && candidate.when.test(low))
  if (rule !== undefined) return { ...base, class: rule.class, rule: rule.id, detail: rule.id }
  return { ...base, class: 'unknown', detail: 'no input row at the foot and no recorded notice' }
}
