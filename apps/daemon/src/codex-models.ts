/**
 * The models Codex lists and the reasoning efforts each publishes, asked of
 * `codex app-server` (`model/list`). It needs no login and spends no usage.
 */

import type { CodexModels } from '../../../packages/deciding/src/codex-effort.js'
import { askCodex, isRecord } from './codex-app-server.js'

/** The list moves with a Codex release or a provider's change, not from tick to tick. */
const KEEP_MS = 10 * 60_000
/** Ask again this soon after a failure: rows may be waiting on the answer. */
const RETRY_MS = 60_000
/** A server that never ends its list is not read for ever. */
const MAX_PAGES = 10

export type CodexModelsReader = () => Promise<CodexModels | null>

/** Keeps the last list, and an old one through a failed read; `null` when none was ever read. */
export function codexModelsReader(options: {
  readonly now: () => number
  /** Asks Codex for one page and gives back the `model/list` result. */
  readonly ask: (cursor: string | null) => Promise<unknown>
}): CodexModelsReader {
  let models: CodexModels | null = null
  let nextAsk = Number.NEGATIVE_INFINITY
  let asking: Promise<void> | undefined
  const refresh = async (): Promise<void> => {
    const read = await readList(options.ask).catch(() => null)
    if (read !== null) models = read
    nextAsk = options.now() + (read === null ? RETRY_MS : KEEP_MS)
  }
  return async () => {
    if (asking === undefined && options.now() >= nextAsk) asking = refresh().finally(() => { asking = undefined })
    await asking
    return models
  }
}

async function readList(ask: (cursor: string | null) => Promise<unknown>): Promise<CodexModels | null> {
  const effortsByName = new Map<string, readonly string[]>()
  let defaultModel: string | undefined
  let cursor: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await ask(cursor)
    if (!isRecord(result) || !Array.isArray(result['data'])) return null
    for (const entry of result['data'] as readonly unknown[]) {
      if (!isRecord(entry)) continue
      if (entry['isDefault'] === true) {
        const name = typeof entry['model'] === 'string' ? entry['model'] : entry['id']
        if (typeof name === 'string') defaultModel = name
      }
      if (!Array.isArray(entry['supportedReasoningEfforts'])) continue
      const efforts = (entry['supportedReasoningEfforts'] as readonly unknown[]).flatMap((option) =>
        isRecord(option) && typeof option['reasoningEffort'] === 'string' ? [option['reasoningEffort']] : [])
      // A launch may name either: `model` is the slug sent to the provider, `id` the list's own name for it.
      for (const name of [entry['id'], entry['model']]) if (typeof name === 'string') effortsByName.set(name.toLowerCase(), efforts)
    }
    const next = result['nextCursor']
    if (typeof next !== 'string' || next === '') break
    cursor = next
  }
  if (effortsByName.size === 0 && defaultModel === undefined) return null
  return { effortsByName, ...(defaultModel === undefined ? {} : { defaultModel }) }
}

/** Ask Codex for one page of its models, the ones its picker hides included: a row may name those too. */
export const askCodexModels = (env: Readonly<Record<string, string | undefined>>, cursor: string | null): Promise<unknown> =>
  askCodex(env, { method: 'model/list', params: { includeHidden: true, ...(cursor === null ? {} : { cursor }) } })
