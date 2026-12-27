import { isAbsolute } from 'node:path'
import { scopeRoots } from '@positronic/runtime'
import { PositronicConfigSchema } from '@positronic/records'
import type { InstallConfig } from './install-config.js'
import { harness } from './install-config.js'
import { parseHosts } from '../../../packages/hosts/src/index.js'
import { isInstanceName } from '../../../packages/deciding/src/names.js'
import { whyAskRouteInvalid } from '../../../packages/deciding/src/ask-route.js'
import {
  HAS_WINDOW_READER, MergeConfig, PoolsConfig, ReviewTiersConfig, SupervisionConfig, TASK_AGENT_KINDS, TaskAgentsConfig, ancestorPools,
  invalidClaudeTaskEffort, isClaudeEffort, readerKindForPool, taskAgentsRoleWhy,
} from '../../../packages/deciding/src/index.js'
import type { RecallInstallMemexConfig } from './install-config.js'

const name = (value: unknown): boolean => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(value)
const instanceName = isInstanceName
const absolute = (value: unknown): boolean => typeof value === 'string' && isAbsolute(value) && !/[\r\n]/.test(value)
const time = (value: unknown): boolean => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
const insist = (condition: unknown, key: string): void => { if (!condition) throw new Error(`Invalid ${key}; fix: edit positronic.config.json`) }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const memexPath = (value: unknown): value is string => typeof value === 'string' && (absolute(value) || value.startsWith('~/'))
const memexClis = ['codex', 'opencode', 'cursor', 'pi', 'omp', 'openclaw', 'copilot']

function validateRecall(value: unknown): { memex: RecallInstallMemexConfig } {
  if (!record(value) || !record(value.memex)) throw new Error('Invalid recall; fix: edit positronic.config.json')
  const raw = value.memex
  const root = raw.root
  const claude = raw.claude
  if (!memexPath(root) || !memexPath(claude)) throw new Error('Invalid recall.memex paths; fix: edit positronic.config.json')
  const clisValue = raw.clis ?? []
  const excludeValue = raw.exclude ?? []
  const embeddingsValue = raw.embeddings ?? true
  const scheduleValue = raw.schedule ?? { every: 'day', hour: 18 }
  if (!Array.isArray(clisValue) || !clisValue.every(cli => typeof cli === 'string' && memexClis.includes(cli))) throw new Error('Invalid recall.memex.clis; fix: edit positronic.config.json')
  if (!Array.isArray(excludeValue) || !excludeValue.every(path => typeof path === 'string' && path.length > 0)) throw new Error('Invalid recall.memex.exclude; fix: edit positronic.config.json')
  if (embeddingsValue !== true && embeddingsValue !== false) throw new Error('Invalid recall.memex.embeddings; fix: edit positronic.config.json')
  if (!record(scheduleValue)) throw new Error('Invalid recall.memex.schedule; fix: edit positronic.config.json')
  const clis = clisValue as RecallInstallMemexConfig['clis']
  const exclude = excludeValue as string[]
  const embeddings = embeddingsValue
  const schedule = scheduleValue
  insist(raw.label === undefined || (typeof raw.label === 'string' && raw.label.length > 0), 'recall.memex.label')
  insist(raw.projects === undefined || (Array.isArray(raw.projects) && raw.projects.every(project => typeof project === 'string' && project.length > 0)), 'recall.memex.projects')
  insist(raw.clientTags === undefined || (record(raw.clientTags) && Object.entries(raw.clientTags).every(([key, tag]) => key.length > 0 && instanceName(tag))), 'recall.memex.clientTags')
  insist(raw.shared === undefined || (Array.isArray(raw.shared) && raw.shared.every(source => typeof source === 'string' && source.length > 0)), 'recall.memex.shared')
  insist(raw.since === undefined || (typeof raw.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.since)), 'recall.memex.since')
  insist(raw.modelCache === undefined || memexPath(raw.modelCache), 'recall.memex.modelCache')
  insist(raw.binary === undefined || memexPath(raw.binary), 'recall.memex.binary')
  insist(Object.keys(schedule).every(key => ['every', 'hour', 'minute', 'weekday'].includes(key)), 'recall.memex.schedule')
  insist((schedule.every === 'day' || schedule.every === 'week'), 'Hourly recall index schedules are not supported; choose day or week')
  insist(typeof schedule.hour === 'number' && Number.isInteger(schedule.hour) && schedule.hour >= 0 && schedule.hour <= 23, 'recall.memex.schedule.hour')
  insist(schedule.minute === undefined || (typeof schedule.minute === 'number' && Number.isInteger(schedule.minute) && schedule.minute >= 0 && schedule.minute <= 59), 'recall.memex.schedule.minute')
  insist(schedule.weekday === undefined || (schedule.every === 'week' && typeof schedule.weekday === 'number' && Number.isInteger(schedule.weekday) && schedule.weekday >= 0 && schedule.weekday <= 6), 'weekday is only valid for a weekly recall index schedule')
  return { memex: { root, claude, clis, exclude, embeddings, schedule: schedule as RecallInstallMemexConfig['schedule'],
    ...(raw.binary === undefined ? {} : { binary: raw.binary as string }), ...(raw.label === undefined ? {} : { label: raw.label as string }),
    ...(raw.projects === undefined ? {} : { projects: raw.projects as string[] }), ...(raw.since === undefined ? {} : { since: raw.since as string }),
    ...(raw.clientTags === undefined ? {} : { clientTags: raw.clientTags as Record<string, string> }),
    ...(raw.shared === undefined ? {} : { shared: raw.shared as string[] }),
    ...(raw.modelCache === undefined ? {} : { modelCache: raw.modelCache as string }) } }
}

/** Check the ending pool's chain using the same runner selection as the daemon. */
function whyLaneEndInvalid(
  lane: InstallConfig['lanes'][number],
  pools: InstallConfig['pools'],
  taskAgents: InstallConfig['taskAgents'],
): string | null {
  const pool = lane.endsWith
  if (pool === undefined) return null
  if (lane.weekly !== undefined) return 'a weekly lane ends with its scheduled windows'
  if (pools === undefined || !Object.hasOwn(pools, pool)) return `no pool is named ${String(pool)}`
  const windows = [pool, ...ancestorPools(pool, pools)]
    .map(name => pools[name]?.budget)
    .filter(budget => budget?.shape === 'window')
  if (windows.length === 0) return `pool ${pool} has no window budget, so it never reaches a line`
  const kind = readerKindForPool(pool, taskAgents, TASK_AGENT_KINDS, pools)
  if (windows.some(budget => budget.reader !== undefined) || (kind !== undefined && HAS_WINDOW_READER[kind])) return null
  return `pool ${pool} has no readable window budget; configure a window reader or a runner kind with one`
}

function validateIntegrations(integrations: NonNullable<InstallConfig['integrations']>): void {
  insist(Array.isArray(integrations), 'integrations')
  for (const lane of integrations) {
    insist(lane && name(lane.name) && Array.isArray(lane.modelFamilies) && lane.modelFamilies.every(v => typeof v === 'string' && /^[\w.-]+$/.test(v)), 'integrations entry')
    harness(lane.harness)
    insist(lane.account === undefined || (typeof lane.account === 'string' && /^[\w.@-]{1,64}$/.test(lane.account)), 'integrations account')
    insist(lane.configRoots === undefined || (typeof lane.configRoots === 'object' && lane.configRoots !== null && !Array.isArray(lane.configRoots)), 'integrations configRoots')
    for (const [key, root] of Object.entries(lane.configRoots ?? {})) { harness(key); insist(absolute(root), 'integrations configRoots') }
    // A declared account is checked through its own harness's root, so that root cannot be left out.
    insist(lane.account === undefined || absolute(lane.configRoots?.[lane.harness]), 'integrations configRoots')
    if (lane.budget !== undefined) {
      const budget = lane.budget
      const instant = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
      insist(budget && ['subscription', 'prepaid', 'credits', 'metered', 'local'].includes(budget.billingKind), `integrations.${lane.name}.budget.billingKind`)
      insist(Number.isFinite(budget.amount) && budget.amount > 0 && typeof budget.unit === 'string' && budget.unit.trim().length > 0, `integrations.${lane.name}.budget amount and unit`)
      insist(instant(budget.period?.startsAt) && instant(budget.period?.endsAt) && budget.period.startsAt < budget.period.endsAt, `integrations.${lane.name}.budget period`)
      insist(instant(budget.resetRule?.previousResetAt) && instant(budget.resetRule?.nextResetAt) && budget.resetRule.previousResetAt < budget.resetRule.nextResetAt, `integrations.${lane.name}.budget resetRule`)
      insist(instant(budget.maxReadingAgeMs) && budget.maxReadingAgeMs > 0, `integrations.${lane.name}.budget.maxReadingAgeMs`)
      insist(Array.isArray(budget.readings) && budget.readings.every(reading => reading && instant(reading.at) && Number.isFinite(reading.amount) && reading.amount >= 0 && typeof reading.unit === 'string' && reading.unit.length > 0 && ['measured', 'estimated'].includes(reading.source)), `integrations.${lane.name}.budget readings`)
    }
  }
  insist(new Set(integrations.map(lane => lane.name)).size === integrations.length, 'unique integration names')
}

export function validateConfig(value: unknown): InstallConfig {
  insist(value && typeof value === 'object' && !Array.isArray(value), 'config')
  const config = value as InstallConfig
  insist(!('paneName' in config) && !('pane' in config), 'name (pane name is derived from name)')
  insist(instanceName(config.name), 'name')
  insist(typeof config.session === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(config.session), 'session')
  insist(absolute(config.folder), 'folder')
  insist(config.chat && typeof config.chat.harness === 'string', 'chat.harness')
  harness(config.chat.harness)
  insist(config.chat.spendShare === undefined || (typeof config.chat.spendShare === 'number' && config.chat.spendShare > 0 && config.chat.spendShare <= 1), 'chat.spendShare')
  insist(config.tasks && Array.isArray(config.tasks.harnesses) && config.tasks.harnesses.length, 'tasks.harnesses')
  for (const selected of config.tasks.harnesses) harness(selected)
  insist(config.roots && record(config.roots) && Object.values(config.roots).every(absolute), 'roots')
  if (typeof config.recall === 'boolean') insist(true, 'recall')
  else config.recall = validateRecall(config.recall)
  insist(config.seeds && Number.isFinite(config.seeds.rate) && config.seeds.rate > 0 && Number.isFinite(config.seeds.ceiling) && config.seeds.ceiling >= 0, 'seeds')
  insist(config.runtime === undefined || absolute(config.runtime), 'runtime')
  insist(config.trustedFolders === undefined || (Array.isArray(config.trustedFolders) && config.trustedFolders.every(absolute)), 'trustedFolders')
  for (const key of ['repos', 'recall', 'vault'] as const) scopeRoots(config.scope, key)
  insist(Array.isArray(config.lanes), 'lanes')
  const names = new Set<string>()
  const starts = new Set<string>()
  for (const lane of config.lanes) {
    insist(lane && name(lane.name) && time(lane.at) && (lane.until === undefined || time(lane.until)) && typeof lane.on === 'boolean', 'lanes entry')
    if (lane.refill === true && lane.until === undefined) {
      throw new Error(`Invalid lanes.${lane.name}.until; a refilling lane requires an until cutoff; fix: edit positronic.config.json`)
    }
    insist(!names.has(lane.name) && !starts.has(lane.at), 'unique lane names and starts')
    names.add(lane.name); starts.add(lane.at)
    insist(lane.weekly === undefined || (record(lane.weekly) && absolute(lane.weekly.template) && absolute(lane.weekly.queue)), `lanes.${lane.name}.weekly`)
    insist(lane.familyCaps === undefined || (
      typeof lane.familyCaps === 'object' && lane.familyCaps !== null && !Array.isArray(lane.familyCaps) &&
      Object.values(lane.familyCaps).every((cap) => Number.isInteger(cap) && cap >= 0)
    ), `lanes.${lane.name}.familyCaps`)
    insist(lane.concurrency === undefined || (Number.isInteger(lane.concurrency) && lane.concurrency > 0), `lanes.${lane.name}.concurrency`)
    insist(lane.poolCaps === undefined || (
      typeof lane.poolCaps === 'object' && lane.poolCaps !== null && !Array.isArray(lane.poolCaps) &&
      Object.entries(lane.poolCaps).every(([pool, cap]) => pool.length > 0 && Number.isInteger(cap) && cap >= 0)
    ), `lanes.${lane.name}.poolCaps`)
  }
  if (config.pools !== undefined) insist(PoolsConfig.safeParse(config.pools).success, 'pools')
  if (config.taskAgents !== undefined) insist(TaskAgentsConfig.safeParse(config.taskAgents).success, 'taskAgents')
  for (const lane of config.lanes) {
    const why = whyLaneEndInvalid(lane, config.pools, config.taskAgents)
    if (why !== null) throw new Error(`Invalid lanes.${lane.name}.endsWith; ${why}; fix: edit positronic.config.json`)
  }
  // the instance config declares no arms and the daemon resolves no role, so a
  // role link would start on the default's model or none. Refuse it here, where the daemon reads config.
  const roleWhy = config.taskAgents === undefined ? null : taskAgentsRoleWhy(TaskAgentsConfig.parse(config.taskAgents))
  if (roleWhy !== null) throw new Error(`Invalid ${roleWhy}; fix: edit positronic.config.json`)
  // The shared schema takes any effort slug, since Codex publishes its own. A Claude pane takes only Claude's: the run pane
  // always runs Claude, and a task link that names no runner does here.
  if (config.run?.effort !== undefined) insist(isClaudeEffort(config.run.effort), 'run.effort')
  const effortKey = config.taskAgents === undefined ? null : invalidClaudeTaskEffort(TaskAgentsConfig.parse(config.taskAgents), 'claude')
  insist(effortKey === null, `${effortKey}.effort`)
  if (config.reviewTiers !== undefined) insist(ReviewTiersConfig.safeParse(config.reviewTiers).success, 'reviewTiers')
  if (config.merge !== undefined) insist(MergeConfig.safeParse(config.merge).success, 'merge')
  if (config.supervision !== undefined) insist(SupervisionConfig.safeParse(config.supervision).success, 'supervision')
  if (config.integrations !== undefined) validateIntegrations(config.integrations)
  insist(config.chat.integration === undefined || absolute(config.integrations?.find(lane => lane.name === config.chat.integration)?.configRoots?.[config.chat.harness]), 'chat.integration')
  parseHosts(config.hosts)
  const routeWhy = config.askRoute === undefined ? null : whyAskRouteInvalid(config.askRoute)
  if (routeWhy !== null) throw new Error(`Invalid askRoute: ${routeWhy}; fix: edit positronic.config.json`)
  const shared = PositronicConfigSchema.safeParse(config)
  insist(shared.success, 'config')
  return shared.data as unknown as InstallConfig
}
