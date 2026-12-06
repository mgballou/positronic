import type { RecallMemexConfig } from '../../../packages/deciding/src/config.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from './command.js'

export type RecallHit = {
  ts?: string
  date?: string
  project?: string
  source_path?: string
  role?: string
  text?: string
  snippet?: string
  passage?: string
}

export type RecallClientScope = {
  tag: string
  clientTags?: Readonly<Record<string, string>>
  shared?: readonly string[]
}

type RecallSearchConfig = Pick<RecallMemexConfig, 'root'> & { binary?: string; modelCache?: string; embeddings?: boolean }

// Widening 100, 200, ... to 10,000 returns at most 22,700 hits across one scoped search.
const MAX_CLIENT_SEARCH_LIMIT = 10_000

const eligibleForClient = (hit: RecallHit, scope: RecallClientScope): boolean => {
  const shared = scope.shared ?? []
  if ((hit.source_path !== undefined && shared.includes(hit.source_path)) || (hit.project !== undefined && shared.includes(hit.project))) return true
  const tags = scope.clientTags ?? {}
  const tag = (hit.source_path === undefined ? undefined : tags[hit.source_path]) ?? (hit.project === undefined ? undefined : tags[hit.project])
  return tag === scope.tag
}

export function searchRecall(
  block: RecallSearchConfig,
  query: string,
  run: Command,
  limit = 12,
  root = block.root,
  clientScope?: RecallClientScope,
): RecallHit[] {
  if (!query.trim()) throw new Error('usage: positronic recall <question> [--limit <n>] [--json]')
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Recall limit must be an integer from 1 to 200')
  if (clientScope !== undefined && clientScope.tag.trim() === '') throw new Error('Client tag must not be empty')
  const binary = block.binary?.startsWith('~/') ? join(homedir(), block.binary.slice(2)) : block.binary ?? 'memex'
  const cache = block.modelCache?.startsWith('~/') ? join(homedir(), block.modelCache.slice(2)) : block.modelCache ?? join(root, '.fastembed_cache')
  let searchLimit = clientScope === undefined
    ? limit
    : Math.min(Math.max(limit, 100), MAX_CLIENT_SEARCH_LIMIT)
  for (;;) {
    const mode = block.embeddings === false ? 'lexical' : 'hybrid'
    const output = run(binary, ['search', '--no-update-check', '--non-interactive', '--root', root, '--mode', mode, '--format', 'json', '--full', '--limit', String(searchLimit), query], undefined, {
      PATH: process.env['PATH'], HOME: process.env['HOME'],
      XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
      XDG_DATA_HOME: process.env['XDG_DATA_HOME'],
      XDG_STATE_HOME: process.env['XDG_STATE_HOME'],
      FASTEMBED_CACHE_DIR: cache, HF_HOME: cache,
    })
    const hits = JSON.parse(output || '[]') as unknown
    if (!Array.isArray(hits)) throw new Error('memex returned an invalid JSON array')
    const records = hits as RecallHit[]
    if (clientScope === undefined) return records
    const eligible = records.filter(hit => eligibleForClient(hit, clientScope))
    if (eligible.length >= limit || records.length < searchLimit || searchLimit >= MAX_CLIENT_SEARCH_LIMIT) return eligible.slice(0, limit)
    searchLimit = Math.min(searchLimit * 2, MAX_CLIENT_SEARCH_LIMIT)
  }
}

export function formatRecall(query: string, hits: readonly RecallHit[], json = false): string {
  if (json) return `${JSON.stringify(hits, null, 2)}\n`
  if (!hits.length) return `recall returned nothing for: ${query}\n`
  return hits.map(hit => {
    const rawDate = hit.date ?? hit.ts ?? ''
    const date = /^\d{4}-\d{2}-\d{2}/.exec(rawDate)?.[0] ?? rawDate
    const passage = hit.passage ?? hit.text ?? hit.snippet ?? ''
    return `${date || 'unknown date'}  [${hit.project ?? 'unknown project'}]  ${hit.role ?? 'unknown role'}\n${passage}`
  }).join('\n\n') + '\n'
}

export function recallSearch(block: RecallSearchConfig, query: string, run: Command, limit = 12, clientScope?: RecallClientScope): string {
  return formatRecall(query, searchRecall(block, query, run, limit, block.root, clientScope))
}
