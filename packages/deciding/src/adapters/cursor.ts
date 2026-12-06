/**
 * **Cursor Agent.** Start as assistant-core's `argsFor` gives it (`--force`,
 * `--model`), with `CURSOR_CONFIG_DIR` for the root, through the `agent`
 * binary the CLI's prerequisites name.
 *
 * Only the isolated logged-out sign-in screen has been recorded, so readiness
 * still reads no screen as ready. Usage is `null`: Cursor reports tokens and
 * context, not spend or a window (`calibrate.ts`). Discovery checks declared
 * models against the account's own `agent models` list when one is given.
 */

import type { ModelCapability } from '../arm.js'
import type { IntegrationAdapter } from '../integration-adapter.js'
import { startWith, type HarnessAdapterOptions } from './harness.js'
import { readUnrecorded } from './unrecorded.js'

/** `gpt-5.3-codex - Codex 5.3`: an id, a spaced dash, a display name. */
const MODEL_ROW = /^(\S+) - \S/

/** Some rows of the recorded list end in zero-width spaces. */
const ZERO_WIDTH = /​/g

/** The model ids `agent models` printed, exactly; a prefix is not a match. */
export const cursorModelIds = (output: string): ReadonlySet<string> =>
  new Set(
    output
      .split('\n')
      .map((line) => MODEL_ROW.exec(line.replace(ZERO_WIDTH, '').trim())?.[1])
      .filter((id): id is string => id !== undefined),
  )

export type CursorAdapterOptions = HarnessAdapterOptions & {
  /** The output of `agent models`, run by the runtime. */
  readonly listModels?: () => Promise<string>
}

/** Declared models, each blocked when the account's list does not name it exactly. */
const discoverCursor =
  (options: CursorAdapterOptions): NonNullable<IntegrationAdapter['discover']> =>
  async () => {
    const declared = options.models ?? []
    if (options.listModels === undefined) return declared
    const listed = cursorModelIds(await options.listModels())
    return declared.map(
      (model): ModelCapability => (listed.has(model.id) ? model : { ...model, blocked: true }),
    )
  }

export const cursorAdapter = (options: CursorAdapterOptions): IntegrationAdapter => ({
  discover: discoverCursor(options),
  start: startWith('cursor', 'agent', options, (request) => ({
    args: ['--force', ...(request.model.length === 0 ? [] : ['--model', request.model])],
  })),
  readiness: readUnrecorded('cursor', {}),
  usage: () => null,
})
