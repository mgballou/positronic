/**
 * **Claude Code.** Readiness from its pane, usage from its status-line payload,
 * start as assistant-core's `claudeArgsFor` gives it.
 *
 * Markers and payload rules are assistant-core's, in
 * `packages/harness/src/pane-block.ts` and `packages/harness/src/status-drop.ts`.
 */

import type { ArmInstant, ArmReading } from '../arm.js'
import type { IntegrationAdapter } from '../integration-adapter.js'
import {
  declaredModels,
  NO_USAGE_RULES,
  startWith,
  type HarnessAdapterOptions,
  type HarnessWindows,
} from './harness.js'
import { readPane, type PaneMarkers } from './pane-screen.js'

/**
 * The auto-mode classifier's refusal in both spellings seen: the pane's
 * `Denied by auto mode classifier`, and the sentence the agent is handed,
 * `denied by the Claude Code auto mode classifier`.
 */
const DENIAL = /denied by (?:the claude code )?auto[ -]mode classifier/i

/** `/rate-limit-options`, which is a choice with or without a caret on it. */
const USAGE_LIMIT_MENU = /\/rate-limit-options|stop and wait for limit to reset/i

export const CLAUDE_CODE_MARKERS: PaneMarkers = { refusal: DENIAL, alwaysChoice: USAGE_LIMIT_MENU }

type Json = Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const windowOf = (block: unknown): HarnessWindows['fiveHour'] => {
  if (!isRecord(block)) return null
  const percent = block['used_percentage']
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return null
  const resets = block['resets_at']
  return {
    percent,
    resetAt: typeof resets === 'number' && Number.isFinite(resets) ? resets * 1000 : null,
  }
}

/**
 * The status-line payload's `rate_limits`, or `null` when the text is not a
 * payload carrying them. **Live is the five-hour block's presence**: an idle
 * pane repaints a payload with `seven_day` alone.
 */
export const claudeCodeWindows = (payload: string): HarnessWindows | null => {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed['rate_limits'])) return null
  const limits = parsed['rate_limits']
  return {
    harness: 'claude-code',
    live: isRecord(limits['five_hour']),
    fiveHour: windowOf(limits['five_hour']),
    week: windowOf(limits['seven_day']),
    source: 'claude-code status-line payload',
  }
}

const usageOf =
  (options: HarnessAdapterOptions) =>
  (observation: string, ctx: { readonly now: ArmInstant }): ArmReading | null => {
    const windows = claudeCodeWindows(observation)
    if (windows === null || !windows.live) return null
    return (options.usageRules ?? NO_USAGE_RULES).reading(windows, ctx)
  }

export const claudeCodeAdapter = (options: HarnessAdapterOptions): IntegrationAdapter => ({
  ...(options.models === undefined ? {} : { discover: declaredModels(options.models) }),
  ...(options.models === undefined ? {} : { declarations: options.models }),
  start: startWith('claude-code', 'claude', options, (request) => ({
    args: request.model.length === 0 ? [] : ['--model', request.model],
  })),
  readiness: (observation) => readPane(observation, CLAUDE_CODE_MARKERS),
  usage: usageOf(options),
})
