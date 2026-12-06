import type { IntegrationAdapter } from '../integration-adapter.js'
import { claudeCodeAdapter } from './claude-code.js'
import { codexAdapter } from './codex.js'
import { copilotAdapter } from './copilot.js'
import { cursorAdapter, type CursorAdapterOptions } from './cursor.js'
import type { HarnessAdapterName } from './harness.js'
import { opencodeAdapter } from './opencode.js'
import { piAdapter } from './pi.js'
import { agyAdapter } from './agy.js'

/** One adapter per supported harness. Only Cursor reads `listModels`. */
export const HARNESS_ADAPTERS: Readonly<
  Record<HarnessAdapterName, (options: CursorAdapterOptions) => IntegrationAdapter>
> = {
  'claude-code': claudeCodeAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  copilot: copilotAdapter,
  opencode: opencodeAdapter,
  pi: piAdapter,
  agy: agyAdapter,
}
