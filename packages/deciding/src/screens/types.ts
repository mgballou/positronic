import type { HarnessAdapterName } from '../adapters/harness.js'

/**
 * What a harness pane is showing, in the seven words the screen reader needs.
 *
 * - `refusal` is the agent's own refused step; it routes around it (FM-PM-07).
 * - `dialog` is a live menu or notice that waits for a key.
 * - `trust` and `update` are dialogs with a policy of their own.
 * - `unknown` is a screen no recorded reading explains.
 */
export type ScreenClass = 'ready' | 'dialog' | 'trust' | 'update' | 'usage-limit' | 'refusal' | 'unknown'

export type ClassifiedScreen = {
  readonly harness: HarnessAdapterName
  readonly class: ScreenClass
  /** `<harness>/<name>` for a rule in the table, or `adapter` when the adapter's own reading decided. */
  readonly rule: string
  /** The whole screen, exactly as read, so a stop can record it. */
  readonly screen: string
  /** What the lowest menu asks, read off the screen, or `null` when no menu is live. */
  readonly asked: string | null
  readonly retryFace: string | null
  readonly detail: string
}

/**
 * What to do about a screen. Every action but `stop` and `hold` lets the pane
 * go on; `stop` carries the screen so the caller records it and frees the slot.
 */
export type ScreenAction =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'leave'; readonly why: string }
  | { readonly kind: 'hold'; readonly retryFace: string | null }
  | { readonly kind: 'keys'; readonly keys: readonly string[]; readonly why: string }
  | { readonly kind: 'resume'; readonly keys: readonly string[] }
  | { readonly kind: 'stop'; readonly reason: string; readonly screen: string }

/** What the caller knows that the screen cannot say. */
export type ScreenContext = {
  /** A fresh reading shows room under the limit the pane stopped on. */
  readonly room: boolean
}
