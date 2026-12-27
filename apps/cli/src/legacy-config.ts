import { isAbsolute, join, posix, resolve, win32 } from 'node:path'

import { claudeWindowCeiling, invalidClaudeTaskEffort, PoolConfig, TaskAgentsConfig } from '../../../packages/deciding/src/index.js'
import { validateConfig } from './config-validation.js'
import type { Harness, InstallConfig, Lane } from './install-config.js'
import { HARNESSES } from './install-config.js'

export const LEGACY_CONFIG = 'assistant.config.json'

export type MappedConfig = {
  readonly config: InstallConfig
  /** Legacy fields with no place in the new schema; they stay in the original file. */
  readonly unmapped: readonly string[]
  /** Path fields explicitly translated or excluded by the adoption path map. */
  readonly pathMappings: readonly { readonly field: string; readonly destination?: string }[]
}

export type LegacyPathMap = {
  readonly roots: readonly { readonly from: string; readonly to: string }[]
  readonly exclude: readonly string[]
}

type Json = Record<string, unknown>

const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined

const refuse = (field: string, why: string): never => {
  throw new Error(`${LEGACY_CONFIG}: ${field} ${why}; fix: edit ${LEGACY_CONFIG} or write positronic.config.json`)
}

const isHarness = (value: unknown): value is Harness => (HARNESSES as readonly unknown[]).includes(value)

type PathEntry = { readonly field: string; readonly value: string }
type NormalizedRoot = { readonly from: string; readonly to: string; readonly windows: boolean }

const PATH_KEYS = new Set(['repo', 'root', 'vault', 'claude', 'modelCache', 'dir', 'envFile', 'settings', 'statusDrop', 'transcriptRoot', 'path'])
/** Fields the generated config has a place for: the scope roots, and the default task runner's files. The config schema is strict, so `helper`, `tuning`, `workspaceLock`, `sources` and the rest of `recall.memex` have none. */
const SCOPE_FIELDS = new Set(['agent.repo', 'channel.repo', 'recall.memex.root'])
const CARRIED_FIELD = /^taskAgents\.default\.(?:envFile|settings)$/
const hasDestination = (field: string): boolean => SCOPE_FIELDS.has(field) || CARRIED_FIELD.test(field)
const isWindowsPath = (value: string): boolean => /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\')
const isAbsoluteLegacyPath = (value: string): boolean => isWindowsPath(value) || value.startsWith('/')

function normalizedPath(value: string, windows: boolean): string {
  const normalized = windows ? win32.normalize(value).replace(/\\/g, '/').replace(/^([A-Z]):/i, (_match, drive: string) => `${drive.toUpperCase()}:`) : posix.normalize(value)
  const compact = windows ? normalized.replace(/\/{2,}/g, '/') : normalized
  return compact.length > 1 ? compact.replace(/\/$/, '') : compact
}

function within(path: string, root: string, windows: boolean): boolean {
  const candidate = windows ? path.toLowerCase() : path
  const base = windows ? root.toLowerCase() : root
  if (base === '/') return candidate.startsWith('/')
  return candidate === base || candidate.startsWith(`${base}/`)
}

function pathEntries(value: unknown, path: string[] = [], inEnv = false): PathEntry[] {
  const record = object(value)
  if (record === undefined) return []
  return Object.entries(record).flatMap(([key, child]) => {
    const next = [...path, key]
    if (typeof child === 'string') {
      const envPath = inEnv && key !== 'PATH' && (/(?:^|_)(?:DIR|HOME|ROOT|PATH)$/.test(key) || isAbsoluteLegacyPath(child))
      return (PATH_KEYS.has(key) || envPath) && child !== '' ? [{ field: next.join('.'), value: child }] : []
    }
    if (Array.isArray(child)) return child.flatMap((entry, index) => pathEntries(entry, [...next.slice(0, -1), `${key}[${index}]`], key === 'env'))
    return pathEntries(child, next, key === 'env')
  })
}

function parsePathMap(value: LegacyPathMap): NormalizedRoot[] {
  if (!Array.isArray(value.roots) || !Array.isArray(value.exclude)) throw new Error('path-map: expected { roots: [{ from, to }], exclude: [] }')
  const roots = value.roots.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || typeof entry.from !== 'string' || typeof entry.to !== 'string') {
      throw new Error(`path-map: roots[${index}] needs string from and to values`)
    }
    const windows = isWindowsPath(entry.from)
    if (!windows && !entry.from.startsWith('/')) throw new Error(`path-map: roots[${index}].from must be an absolute Windows or POSIX path`)
    if (!entry.to.startsWith('/')) throw new Error(`path-map: roots[${index}].to must be an absolute WSL2 path; fix: supply its Linux destination`)
    return { from: normalizedPath(entry.from, windows), to: posix.normalize(entry.to), windows }
  })
  for (let i = 0; i < roots.length; i += 1) {
    for (let j = i + 1; j < roots.length; j += 1) {
      const a = roots[i]!
      const b = roots[j]!
      if (a.windows === b.windows && (within(a.from, b.from, a.windows) || within(b.from, a.from, b.windows))) {
        throw new Error(`path-map: roots[${i}] and roots[${j}] overlap; fix: provide non-overlapping source roots`)
      }
    }
  }
  return roots
}

export function parseLegacyPathMap(value: unknown): LegacyPathMap {
  const record = object(value)
  if (record === undefined || !Array.isArray(record['roots']) || !Array.isArray(record['exclude'])) {
    throw new Error('path-map: expected { roots: [{ from, to }], exclude: [] }')
  }
  if (Object.keys(record).some(key => key !== 'roots' && key !== 'exclude')) throw new Error('path-map: only roots and exclude are supported')
  const roots = record['roots'].map((entry, index) => {
    const root = object(entry)
    if (root === undefined || typeof root['from'] !== 'string' || typeof root['to'] !== 'string') {
      throw new Error(`path-map: roots[${index}] needs string from and to values`)
    }
    if (Object.keys(root).some(key => key !== 'from' && key !== 'to')) throw new Error(`path-map: roots[${index}] only supports from and to`)
    return { from: root['from'], to: root['to'] }
  })
  const exclude = record['exclude']
  if (!exclude.every((field): field is string => typeof field === 'string')) {
    throw new Error('path-map: exclude must contain only field names')
  }
  const parsed = { roots, exclude }
  parsePathMap(parsed)
  return parsed
}

function translatePath(field: string, value: string, roots: readonly NormalizedRoot[]): string {
  if (!isAbsoluteLegacyPath(value)) return value
  const windows = isWindowsPath(value)
  const source = normalizedPath(value, windows)
  const matches = roots.filter(root => root.windows === windows && within(source, root.from, windows))
  if (matches.length === 0) throw new Error(`path-map: ${field} has no matching root; fix: add a root mapping or list the field in exclude`)
  if (matches.length !== 1) throw new Error(`path-map: ${field} matches more than one root; fix: use non-overlapping roots`)
  const root = matches[0]!
  const suffix = source.slice(root.from.length).replace(/^\//, '')
  return suffix === '' ? root.to : posix.join(root.to, ...suffix.split('/'))
}

type PathMapping = { readonly field: string; readonly destination?: string }

/**
 * Translate each absolute path field. A field either reaches the generated
 * config (`hasDestination`) or the map must exclude it by name: reporting a path
 * as translated while the config lacks it would drop it unseen. A relative path
 * in a field with a destination is refused, as the config needs an absolute one; with no
 * destination it needs no root and stays among the unmapped fields.
 */
function applyPathMap(source: Json, pathMap: LegacyPathMap): { readonly entries: readonly PathEntry[]; readonly mapped: ReadonlyMap<string, string>; readonly pathMappings: readonly PathMapping[] } {
  const roots = parsePathMap(pathMap)
  const entries = pathEntries(source)
  const known = new Set(entries.map(entry => entry.field))
  const excludes = new Set(pathMap.exclude)
  for (const field of excludes) {
    if (!known.has(field)) throw new Error(`path-map: exclude ${field} names no configured path field; fix: remove it or use a field from ${LEGACY_CONFIG}`)
  }
  const usedRoots = new Set<NormalizedRoot>()
  const mapped = new Map<string, string>()
  const pathMappings: PathMapping[] = []
  for (const entry of entries) {
    if (excludes.has(entry.field)) {
      pathMappings.push({ field: entry.field })
      continue
    }
    if (!isAbsoluteLegacyPath(entry.value)) {
      if (hasDestination(entry.field)) throw new Error(`path-map: ${entry.field} is relative, but the generated config needs an absolute path; fix: write an absolute path or exclude it`)
      continue
    }
    if (!hasDestination(entry.field)) {
      throw new Error(`path-map: ${entry.field} has no destination in the generated config; fix: list it in exclude`)
    }
    const destination = translatePath(entry.field, entry.value, roots)
    mapped.set(entry.field, destination)
    pathMappings.push({ field: entry.field, destination })
    const windows = isWindowsPath(entry.value)
    const normalized = normalizedPath(entry.value, windows)
    const root = roots.find(candidate => candidate.windows === windows && within(normalized, candidate.from, windows))
    if (root !== undefined) usedRoots.add(root)
  }
  for (const [index, root] of roots.entries()) {
    if (!usedRoots.has(root)) throw new Error(`path-map: roots[${index}] is stale; fix: remove it or update a path field in ${LEGACY_CONFIG}`)
  }
  return { entries, mapped, pathMappings }
}

/**
 * The old engine's task runners: `taskAgents.default`'s runner files (the translated paths) and
 * its pane environment, and the runner or runner chain for each row class (`byClass`), checked
 * against Positronic's table. Without `byClass` a row that names no agent started with no model
 * (2 of 16 morning rows).
 */
function carriedTaskAgents(source: Json, translated: ReadonlyMap<string, string>, use: (path: string) => void, fallbackKind: Harness): Record<string, unknown> {
  const legacy = object(source['taskAgents'])
  const task: Record<string, unknown> = Object.fromEntries((['envFile', 'settings'] as const).flatMap(key => {
    const value = translated.get(`taskAgents.default.${key}`)
    return value === undefined ? [] : [[key, value] as const]
  }))
  const env = object(legacy?.['default'])?.['env']
  if (env !== undefined) task['env'] = env
  const byClass = object(legacy?.['byClass'])
  const carried = { ...(Object.keys(task).length === 0 ? {} : { default: task }), ...(byClass === undefined ? {} : { byClass }) }
  if (Object.keys(carried).length === 0) return {}
  const parsed = TaskAgentsConfig.safeParse(carried)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return refuse(`taskAgents${issue === undefined || issue.path.length === 0 ? '' : `.${issue.path.join('.')}`}`, `does not fit Positronic's task agents (${issue?.message ?? 'invalid'})`)
  }
  const invalidEffort = invalidClaudeTaskEffort(parsed.data, fallbackKind)
  if (invalidEffort !== null) return refuse(invalidEffort, "does not fit Positronic's task agents (unsupported Claude effort)")
  if (env !== undefined) use('taskAgents.default.env')
  for (const name of Object.keys(byClass ?? {})) use(`taskAgents.byClass.${name}`)
  return { taskAgents: carried }
}

/**
 * The herdr session the old engine's panes live in, read from its `herdr.socket`: herdr's own
 * socket is the `default` session, and `sessions/<name>/herdr.sock` is `<name>`. Any other socket,
 * or none, keeps the instance's name. Writing the name alone made `start` build a second desk in a
 * session nobody uses.
 */
function legacySession(source: Json, home: string, name: string, use: (path: string) => void): string {
  const { herdr: section } = source
  const socket = object(section)?.['socket']
  if (typeof socket !== 'string') return name
  const path = resolve(socket.startsWith('~/') ? join(home, socket.slice(2)) : socket)
  const herdr = resolve(home, '.config/herdr')
  const named = /^(.*)\/sessions\/([a-z][a-z0-9_-]{0,31})\/herdr\.sock$/.exec(path)
  const session = path === join(herdr, 'herdr.sock') ? 'default' : named?.[1] === herdr ? named[2] : undefined
  if (session === undefined) return name
  use('herdr.socket')
  return session
}

/** Every leaf path, cut to three segments so a long map reads as one line per entry. */
function leaves(value: unknown, path: string[] = []): string[] {
  const entries = object(value)
  if (entries === undefined || (path.length >= 3)) return [path.join('.')]
  return Object.entries(entries).flatMap(([key, child]) => leaves(child, [...path, key]))
}

function detailedLeaves(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) return value.flatMap((entry, index) => {
    const last = path.at(-1)
    const indexed = last === undefined ? `[${index}]` : `${last}[${index}]`
    return detailedLeaves(entry, last === undefined ? [indexed] : [...path.slice(0, -1), indexed])
  })
  const entries = object(value)
  if (entries === undefined) return path.length === 0 ? [] : [path.join('.')]
  return Object.entries(entries).flatMap(([key, child]) => detailedLeaves(child, [...path, key]))
}

/**
 * Pool fields whose legacy and Positronic shapes are the same (`PoolConfig`), so
 * they carry over as they are. `models` is the exact slugs an agy route needs: without
 * it every agy row is refused `no-runner-serves-its-model`. `agent` is not one of them:
 * `carriedPools` carries it only when no path map is given.
 */
const POOL_FIELDS = ['concurrency', 'models', 'parent', 'arm', 'budget', 'benched'] as const

/**
 * Each legacy pool's carried fields, checked against the Positronic pool schema.
 *
 * `agent` (how a Claude pool's panes start: permission mode and a settings file) carries
 * only when no path map is given. Its settings path is on this machine then; a moved
 * instance's path would need the map to translate it, so with a map it stays unmapped.
 */
function carriedPools(source: Json, use: (path: string) => void, carryAgent: boolean): Record<string, PoolConfig> {
  const pools: Record<string, PoolConfig> = {}
  for (const [poolName, entry] of Object.entries(object(source['pools']) ?? {})) {
    const pool = object(entry) ?? refuse(`pools.${poolName}`, 'is not an object')
    const fields = carryAgent ? [...POOL_FIELDS, 'agent'] : POOL_FIELDS
    const carried = Object.fromEntries(fields.flatMap(field => pool[field] === undefined ? [] : [[field, pool[field]] as const]))
    // Legacy pools required positive seats. Only native pool controls can hold at zero.
    seats(`pools.${poolName}.concurrency`, carried['concurrency'])
    const parsed = PoolConfig.safeParse(carried)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const at = issue === undefined || issue.path.length === 0 ? '' : `.${issue.path.join('.')}`
      return refuse(`pools.${poolName}${at}`, `does not fit a Positronic pool (${issue?.message ?? 'invalid'})`)
    }
    pools[poolName] = parsed.data
    for (const field of Object.keys(carried)) use(`pools.${poolName}.${field}`)
  }
  return pools
}

/** A lane's `refill`: a refilling lane needs the `until` cutoff Positronic stops starting work at. */
function laneRefill(laneName: string, refill: unknown, until: string | undefined): { refill: true; until: string } | Record<string, never> {
  if (refill === undefined || refill === false) return {}
  if (refill !== true) return refuse(`lanes.${laneName}.refill`, 'is not true or false')
  if (until === undefined) return refuse(`lanes.${laneName}.refill`, 'is true, but the lane has no until cutoff')
  return { refill: true, until }
}

/** A positive whole number, or a refusal naming the field. */
function seats(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return refuse(field, 'is not a positive whole number')
  return value
}

/**
 * A lane's `concurrency` and its per-pool caps (`pools`, written as `poolCaps`): how many tasks
 * a run of the lane holds at once, and how many of those each pool may take.
 */
function laneSeats(laneName: string, lane: Json): { concurrency?: number; poolCaps?: Record<string, number> } {
  const concurrency = lane['concurrency'] === undefined ? undefined : seats(`lanes.${laneName}.concurrency`, lane['concurrency'])
  const pools = lane['pools'] === undefined ? undefined : object(lane['pools']) ?? refuse(`lanes.${laneName}.pools`, 'is not an object')
  const poolCaps = pools === undefined ? undefined : Object.fromEntries(Object.entries(pools).map(([pool, cap]) => [pool, seats(`lanes.${laneName}.pools.${pool}`, cap)]))
  return { ...(concurrency === undefined ? {} : { concurrency }), ...(poolCaps === undefined ? {} : { poolCaps }) }
}

/** A daily cron (`M H * * *`) as the lane's start time. Anything else has no faithful mapping. */
function dailyStart(name: string, cron: unknown): string {
  const match = typeof cron === 'string' ? /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron.trim()) : null
  const minute = Number(match?.[1])
  const hour = Number(match?.[2])
  if (!match || minute > 59 || hour > 23) return refuse(`lanes.${name}.cron`, 'is not a daily schedule')
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

type CarriedPrompts = { task?: string; assistant?: string; fragments?: Record<string, string>; skills?: Record<string, string> }

/**
 * The old engine's prompt settings. The task preamble holds the done contract (how and where a
 * task writes its completion record), so an adopted task that never reads it cannot finish. The
 * assistant preamble opens every prompt to the run pane, and `skills` names the instance's skill
 * for each prompt kind, which the prompt's last line tells the pane to answer with.
 */
function carriedPrompts(source: Json, use: (path: string) => void): { prompts?: CarriedPrompts } {
  const prompts = object(source['prompts'])
  const preamble = object(prompts?.['preamble'])
  const carried: CarriedPrompts = {}
  for (const key of ['task', 'assistant'] as const) {
    const text = preamble?.[key]
    if (typeof text === 'string' && text.trim() !== '') {
      carried[key] = text
      use(`prompts.preamble.${key}`)
    }
  }
  const skills = Object.entries(object(prompts?.['skills']) ?? {})
    .filter((entry): entry is [string, string] => /^[a-z][a-z0-9-]*$/.test(entry[0]) && typeof entry[1] === 'string' && entry[1].trim() !== '')
  if (skills.length > 0) {
    carried.skills = Object.fromEntries(skills)
    for (const [key] of skills) use(`prompts.skills.${key}`)
  }
  const fragments = Object.entries(object(prompts?.['fragments']) ?? {})
    .filter((entry): entry is [string, string] => /^[a-z][a-z0-9-]*$/.test(entry[0]) && typeof entry[1] === 'string' && entry[1].trim() !== '')
  if (fragments.length > 0) {
    carried.fragments = Object.fromEntries(fragments)
    for (const [key] of fragments) use(`prompts.fragments.${key}`)
  }
  return Object.keys(carried).length === 0 ? {} : { prompts: carried }
}
/**
 * Map the legacy config onto the new schema (proposal 012, rule 2; live-install
 * plan, "Config"). Identity, lanes, model choices and repository paths carry
 * over; every lane arrives off (ADR 0007), and roots are new and per lane, as
 * the plan's harness section requires. A field with no destination is listed,
 * never dropped silently: the original file stays as it is for rollback.
 */
export function mapLegacyConfig(legacy: unknown, folder: string, home: string, pathMap?: LegacyPathMap): MappedConfig {
  const source = object(legacy) ?? refuse('config', 'is not an object')
  const agent = object(source['agent']) ?? refuse('agent', 'is missing')
  const used = new Set<string>()
  const use = (path: string): void => { used.add(path) }
  const mappedPaths = pathMap === undefined ? undefined : applyPathMap(source, pathMap)
  const translated = mappedPaths?.mapped ?? new Map<string, string>()
  for (const field of translated.keys()) use(field)

  if (typeof agent['name'] !== 'string') refuse('agent.name', 'is missing')
  // The legacy `agent.name` is the run pane's name in older installs ("sample-runner"); the
  // engine derives the run pane as `${name}-runner`, so the instance is the name
  // without that suffix. A name with no suffix is already the agent's name.
  const name = (agent['name'] as string).trim().toLowerCase().replace(/-runner$/, '')
  use('agent.name')

  const repos = [resolve(folder)]
  const agentRepo = translated.get('agent.repo') ?? (pathMap === undefined && typeof agent['repo'] === 'string' ? agent['repo'] : undefined)
  if (agentRepo !== undefined && isAbsolute(agentRepo)) {
    if (!repos.includes(resolve(agentRepo))) repos.push(resolve(agentRepo))
    use('agent.repo')
  }
  const channelRepo = translated.get('channel.repo')
  if (channelRepo !== undefined && isAbsolute(channelRepo) && !repos.includes(resolve(channelRepo))) repos.push(resolve(channelRepo))

  const models = Object.entries(object(source['models']) ?? {})
  const integrations: { name: string; harness: Harness; modelFamilies: string[] }[] = []
  for (const [key, entry] of models) {
    const lane = object(entry)?.['lane']
    const model = object(entry)?.['model']
    if (!isHarness(lane) || typeof model !== 'string' || !/^[\w.-]+$/.test(model)) continue
    const integration = integrations.find(i => i.harness === lane) ?? integrations[integrations.push({ name: lane, harness: lane, modelFamilies: [] }) - 1]!
    if (!integration.modelFamilies.includes(model)) integration.modelFamilies.push(model)
    use(`models.${key}.lane`); use(`models.${key}.model`)
  }
  // A pool named for a harness that lists its models (the old engine's `pools.agy.models`)
  // makes that harness a task harness too, with those models as its families.
  for (const [poolName, entry] of Object.entries(object(source['pools']) ?? {})) {
    const listed = object(entry)?.['models']
    if (!isHarness(poolName) || !Array.isArray(listed)) continue
    if (!listed.every((model): model is string => typeof model === 'string' && /^[\w.-]+$/.test(model))) refuse(`pools.${poolName}.models`, 'names a model that is not a plain id')
    const integration = integrations.find(i => i.harness === poolName) ?? integrations[integrations.push({ name: poolName, harness: poolName, modelFamilies: [] }) - 1]!
    for (const model of listed) if (!integration.modelFamilies.includes(model)) integration.modelFamilies.push(model)
  }

  const chosen = agent['model']
  const chat = models.find(([key, entry]) => key === chosen || object(entry)?.['model'] === chosen)
  const chatLane = object(chat?.[1])?.['lane']
  if (!isHarness(chatLane)) return refuse('agent.model', 'does not name a model on a harness lane')
  use('agent.model')

  const lanes: Lane[] = Object.entries(object(source['lanes']) ?? {}).map(([laneName, entry]) => {
    const lane = object(entry) ?? refuse(`lanes.${laneName}`, 'is not an object')
    const until = lane['until']
    if (until !== null && until !== undefined && typeof until !== 'string') refuse(`lanes.${laneName}.until`, 'is not a time')
    const refill = laneRefill(laneName, lane['refill'], typeof until === 'string' ? until : undefined)
    const laneSeatsCarried = laneSeats(laneName, lane)
    use(`lanes.${laneName}.cron`); use(`lanes.${laneName}.until`); use(`lanes.${laneName}.refill`)
    use(`lanes.${laneName}.concurrency`); use(`lanes.${laneName}.pools`)
    return { name: laneName, at: dailyStart(laneName, lane['cron']), ...(typeof until === 'string' ? { until } : {}), ...refill, ...laneSeatsCarried, on: false }
  })
  const pools = carriedPools(source, use, pathMap === undefined)

  const harnesses = [chatLane, ...integrations.map(i => i.harness).filter(h => h !== chatLane)]
  const recallRoot = translated.get('recall.memex.root') ?? join(resolve(folder), 'recall')
  const config = validateConfig({
    name, folder: resolve(folder), session: legacySession(source, home, name, use),
    chat: { harness: chatLane }, tasks: { harnesses },
    lanes, recall: false, seedCeilingVersion: 1, seeds: { rate: 1, ceiling: claudeWindowCeiling(pools) },
    roots: Object.fromEntries(HARNESSES.map(h => [h, join(home, '.config', 'positronic', name, h)])),
    integrations,
    scope: { repos, recall: recallRoot, vault: join(resolve(folder), 'vault') },
    ...(Object.keys(pools).length === 0 ? {} : { pools }),
    ...carriedPrompts(source, use),
    ...carriedTaskAgents(source, translated, use, chatLane),
  })
  const legacyLeaves = pathMap === undefined ? leaves(source) : detailedLeaves(source)
  // A carried field may hold a whole object (`pools.<name>.budget`); every leaf under it is carried too.
  const carried = (path: string): boolean => [...used].some(field => path === field || path.startsWith(`${field}.`) || path.startsWith(`${field}[`))
  const unmapped = [...new Set(legacyLeaves.filter(path => !carried(path)))].sort()
  return { config, unmapped, pathMappings: mappedPaths?.pathMappings ?? [] }
}
