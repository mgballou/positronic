import type { RecallMemexConfig } from '../../../packages/deciding/src/config.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from './command.js'
import { commandUsage } from './help.js'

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

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? []
const alphabet = 'abcdefghijklmnopqrstuvwxyz'
const MAX_TYPO_WORDS = 3
const MAX_TYPO_WORD_LENGTH = 16
const MIN_TYPO_CANDIDATES = 50
const MAX_TYPO_OUTPUT_BYTES = 512 * 1024

type Term = { word: string; variants: ReadonlySet<string> }

function spellingVariants(word: string): Set<string> {
  const variants = new Set<string>()
  for (let i = 0; i <= word.length; i += 1) {
    const before = word.slice(0, i)
    const after = word.slice(i)
    for (const letter of alphabet) variants.add(before + letter + after)
    if (!after) break
    variants.add(before + after.slice(1))
    for (const letter of alphabet) variants.add(before + letter + after.slice(1))
    if (after.length > 1) variants.add(before + after[1] + after[0] + after.slice(2))
  }
  return variants
}

function matchEvidence(hit: RecallHit, terms: readonly Term[]): { exact: number; approximate: number } {
  const hitWords = [...new Set(words([hit.passage, hit.text, hit.snippet].filter(Boolean).join(' ')))]
  let exact = 0
  let approximate = 0
  for (const { word, variants } of terms) {
    if (hitWords.includes(word)) exact += 1
    else if (hitWords.some(hitWord => variants.has(hitWord))) approximate += 1
  }
  return { exact, approximate }
}

const keyOf = (hit: RecallHit): string => `${hit.source_path ?? hit.project ?? ''}\0${hit.text ?? hit.passage ?? hit.snippet ?? ''}`

function mergeSpellingMatches(primary: RecallHit[], candidates: RecallHit[], terms: Term[], limit: number): RecallHit[] {
  const seen = new Set(primary.map(keyOf))
  const strength = ({ exact, approximate }: ReturnType<typeof matchEvidence>): number => 2 * exact + approximate
  const primaryScores = primary.map(hit => strength(matchEvidence(hit, terms)))
  const matches: { hit: RecallHit; score: number }[] = []
  for (const hit of candidates) {
    const key = keyOf(hit)
    if (seen.has(key)) continue
    seen.add(key)
    const evidence = matchEvidence(hit, terms)
    if (evidence.approximate > 0) matches.push({ hit, score: strength(evidence) })
  }
  matches.sort((left, right) => right.score - left.score)

  // Preserve memex's primary order. A fallback can displace weaker tail hits,
  // but it comes after every primary hit with equal or stronger word evidence.
  const before = Array.from({ length: primary.length + 1 }, (): RecallHit[] => [])
  for (const { hit, score } of matches) {
    const position = primaryScores.findLastIndex(primaryScore => primaryScore >= score) + 1
    before[position]!.push(hit)
  }
  return primary.flatMap((hit, index) => [...before[index]!, hit]).concat(before[primary.length]!).slice(0, limit)
}

export function searchRecall(
  block: RecallSearchConfig,
  query: string,
  run: Command,
  limit = 12,
  root = block.root,
  clientScope?: RecallClientScope,
): RecallHit[] {
  if (!query.trim()) throw new Error(commandUsage('recall', '--folder'))
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Recall limit must be an integer from 1 to 200')
  if (clientScope !== undefined && clientScope.tag.trim() === '') throw new Error('Client tag must not be empty')
  const binary = block.binary?.startsWith('~/') ? join(homedir(), block.binary.slice(2)) : block.binary ?? 'memex'
  const cache = block.modelCache?.startsWith('~/') ? join(homedir(), block.modelCache.slice(2)) : block.modelCache ?? join(root, '.fastembed_cache')
  const mode = block.embeddings === false ? 'lexical' : 'hybrid'
  const search = (searchQuery: string, searchMode: 'lexical' | 'hybrid', requested: number, maxBuffer?: number): RecallHit[] => {
    let searchLimit = clientScope === undefined
      ? requested
      : Math.min(Math.max(requested, 100), MAX_CLIENT_SEARCH_LIMIT)
    const bufferArgs: [maxBuffer?: number] = maxBuffer === undefined ? [] : [maxBuffer]
    for (;;) {
      const output = run(binary, ['search', '--no-update-check', '--non-interactive', '--root', root, '--mode', searchMode, '--format', 'json', '--full', '--limit', String(searchLimit), searchQuery], undefined, {
        PATH: process.env['PATH'], HOME: process.env['HOME'],
        XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
        XDG_DATA_HOME: process.env['XDG_DATA_HOME'],
        XDG_STATE_HOME: process.env['XDG_STATE_HOME'],
        FASTEMBED_CACHE_DIR: cache, HF_HOME: cache,
      }, ...bufferArgs)
      const hits = JSON.parse(output || '[]') as unknown
      if (!Array.isArray(hits)) throw new Error('memex returned an invalid JSON array')
      const records = hits as RecallHit[]
      if (clientScope === undefined) return records
      const eligible = records.filter(hit => eligibleForClient(hit, clientScope))
      if (eligible.length >= requested || records.length < searchLimit || searchLimit >= MAX_CLIENT_SEARCH_LIMIT) return eligible
      searchLimit = Math.min(searchLimit * 2, MAX_CLIENT_SEARCH_LIMIT)
    }
  }
  const primary = search(query, mode, limit).slice(0, limit)
  const queryWords = [...new Set(words(query))]
  const typoWords = queryWords.filter(word => word.length >= 4 && word.length <= MAX_TYPO_WORD_LENGTH && /^[a-z]+$/.test(word))
    .sort((left, right) => right.length - left.length).slice(0, MAX_TYPO_WORDS)
  if (!typoWords.length) return primary

  const terms = typoWords.map(word => {
    const variants = spellingVariants(word)
    for (const literal of queryWords) variants.delete(literal)
    return { word, variants }
  })
  if (primary.length === limit && primary.every(hit => matchEvidence(hit, terms).exact === terms.length)) return primary

  // Memex's lexical query matches any indexed term. Batch the variants into one
  // fallback and keep them out of the embedding model when the primary uses hybrid.
  const expanded = [...new Set(terms.flatMap(term => [...term.variants]))].join(' ')
  // Retrieve a wider window because stemming and duplicates can consume candidate slots.
  try {
    const candidates = search(expanded, 'lexical', Math.max(limit, MIN_TYPO_CANDIDATES), MAX_TYPO_OUTPUT_BYTES)
    return mergeSpellingMatches(primary, candidates, terms, limit)
  } catch {
    // Spelling recovery is optional. Keep the full-query results if it fails.
    return primary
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
