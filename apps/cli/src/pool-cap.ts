import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readText, repository } from '@positronic/runtime'
import { lanePoolConcurrency, poolAdmissionConcurrency, SchedulerCapsSchema } from '@positronic/records'
import type { ControlFile } from '@positronic/records'
import { activeRuns } from './active-run.js'
import type { Env, Result } from './control.js'
import { REFUSED, USAGE, WRITTEN, stateDir } from './control.js'
import { readConfig, writeConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { validateConfig } from './config-validation.js'
import { weeklyTemplateFile } from '../../../packages/runtime/src/weekly-files.js'
import { isMeterPool } from '../../../packages/deciding/src/task-agent.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'

export type EffectivePoolCap = {
  readonly lane: string
  readonly pool: string
  readonly cap: number | null
  readonly limitedBy: string
  readonly familyCaps: Readonly<Record<string, number>> | null
}

export function effectivePoolCaps(config: InstallConfig, weeklyCaps: Readonly<Record<string, Readonly<Record<string, number>>>> = {}): EffectivePoolCap[] {
  const pools = config.pools ?? {}
  const lanes = config.lanes
  const schedulerDefaults = SchedulerCapsSchema.parse({}).pools
  const poolNames = [...new Set([
    ...Object.keys(pools), ...Object.keys(schedulerDefaults),
    ...lanes.flatMap((lane) => Object.keys(lane.poolCaps ?? {})),
    ...Object.values(weeklyCaps).flatMap((caps) => Object.keys(caps)),
  ])]
  return lanes.flatMap((lane) => poolNames.map((pool) => {
    const relatedLanes = lanes.filter((candidate) => (candidate.pool ?? candidate.name) === (lane.pool ?? lane.name))
    const familyCaps = Object.fromEntries([...new Set(relatedLanes.flatMap((candidate) => Object.keys(candidate.familyCaps ?? {})))].map((family) => [
      family,
      Math.min(...relatedLanes.flatMap((candidate) => candidate.familyCaps?.[family] === undefined ? [] : [candidate.familyCaps[family]!])),
    ]))
    const listedFamilyCaps = Object.keys(familyCaps).length === 0 ? null : familyCaps
    if (lane.weekly !== undefined) {
      const caps = weeklyCaps[lane.name]
      const cap = caps?.[pool]
      return {
        lane: lane.name,
        pool,
        cap: null,
        limitedBy: cap === undefined
          ? `weekly schedule owns caps (${lane.weekly.template})`
          : `weekly schedule owns caps (template default ${pool} ${cap}; occurrence exceptions may override; ${lane.weekly.template})`,
        familyCaps: listedFamilyCaps,
      }
    }
    const ancestors: string[] = []
    let current: string | undefined = pool
    while (current !== undefined) {
      ancestors.push(current)
      current = pools[current]?.parent
    }
    const constraints = ancestors.map((ancestor) => {
      const configured = pools[ancestor]?.concurrency
      const laneCap = lane.poolCaps?.[ancestor]
      const runOverride = laneCap === undefined ? undefined : lanePoolConcurrency(configured, laneCap)
      const cap = poolAdmissionConcurrency(configured, runOverride, schedulerDefaults[ancestor])
      const setting = laneCap !== undefined && (configured === undefined || laneCap <= configured)
        ? `lanes[${lane.name}].poolCaps.${ancestor}`
        : configured !== undefined ? `pools.${ancestor}.concurrency` : `scheduler.defaults.pools.${ancestor}`
      return { cap, setting }
    })
    const laneConcurrency = lane.concurrency ?? 1
    constraints.push({
      cap: laneConcurrency,
      setting: lane.concurrency === undefined
        ? `lanes[${lane.name}].concurrency (default 1)`
        : `lanes[${lane.name}].concurrency`,
    })
    const cap = Math.min(...constraints.map((constraint) => constraint.cap))
    const limitedBy = constraints.filter((constraint) => constraint.cap === cap).map((constraint) => constraint.setting).join(', ')
    return { lane: lane.name, pool, cap, limitedBy, familyCaps: listedFamilyCaps }
  }))
}

export async function poolCapsForInstance(config: InstallConfig): Promise<EffectivePoolCap[]> {
  const weeklyCaps: Record<string, Readonly<Record<string, number>>> = {}
  for (const lane of config.lanes) {
    if (lane.weekly === undefined) continue
    try {
      const template = await weeklyTemplateFile.read(lane.weekly.template)
      if (template !== null) weeklyCaps[lane.name] = template.caps.pools
    } catch {
      // Still identify schedule ownership when a template is unavailable to the status command.
    }
  }
  return effectivePoolCaps(config, weeklyCaps)
}

export async function formatPoolCaps(config: InstallConfig): Promise<string> {
  const caps = await poolCapsForInstance(config)
  if (caps.length === 0) return 'No lanes or pools are configured.\n'
  return `${caps.map((item) => {
    const cap = item.cap === null ? 'schedule-owned' : String(item.cap)
    const familyCaps = item.familyCaps === null ? '' : `; family caps ${Object.entries(item.familyCaps).map(([family, value]) => `${family} ${value}`).join(', ')}`
    return `${item.lane}: ${item.pool} ${cap} (${item.limitedBy}${familyCaps})`
  }).join('\n')}\n`
}

type Change = { readonly pool: string; readonly lane?: string; readonly previous: number; readonly next: number }

export async function poolCapCommand(args: readonly string[], env: Env = process.env): Promise<Result> {
  let folder: string | undefined
  let pool: string | undefined
  let lane: string | undefined
  let run: string | undefined
  let concurrency: number | undefined
  let cap: number | undefined
  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      if (arg === '--folder') folder = args[++i]
      else if (arg === '--pool') pool = args[++i]
      else if (arg === '--lane') lane = args[++i]
      else if (arg === '--run') run = args[++i]
      else if (arg === '--concurrency') concurrency = positive(args[++i], '--concurrency')
      else if (arg === '--cap') cap = positive(args[++i], '--cap')
      else throw new Error(`usage: positronic pool-cap --folder <instance folder> [--pool <pool> --concurrency <n> | --lane <lane> --pool <pool> --cap <n>] [--run <live run id>]`)
    }
    if (folder === undefined) throw new Error('usage: positronic pool-cap --folder <instance folder> [--pool <pool> --concurrency <n> | --lane <lane> --pool <pool> --cap <n>] [--run <live run id>]')
    const setting = concurrency !== undefined || cap !== undefined
    if (!setting) {
      if (pool !== undefined || lane !== undefined || run !== undefined) throw new Error('showing caps takes no --pool, --lane, or --run')
      return { code: WRITTEN, stdout: await formatPoolCaps(await readConfig(folder)), stderr: '' }
    }
    if (pool === undefined || (concurrency !== undefined) === (cap !== undefined)) throw new Error('set one of --concurrency or --cap with --pool')
    const poolName = pool
    if ((concurrency !== undefined && lane !== undefined) || (cap !== undefined && lane === undefined)) throw new Error('--concurrency sets a pool; --cap needs --lane')
    const config = await readConfig(folder)
    const named = config.pools?.[poolName]
    if (named !== undefined && isMeterPool(named)) throw new Error(`pool ${poolName} is a dollar meter with no slots; no cap gives it one`)
    const schedulerDefaults = SchedulerCapsSchema.parse({}).pools
    const before = config.pools?.[poolName]?.concurrency ?? schedulerDefaults[poolName]
    if (before === undefined) throw new Error(`unknown pool ${poolName}`)
    const home = env.HOME ?? homedir()
    const root = stateDir(config.name, env, home)
    let claimedLane: InstallConfig['lanes'][number] | undefined
    if (run !== undefined) {
      const liveRuns = await activeRuns(config.name, root, machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) }))
      if (!liveRuns.some((item) => item.run === run)) throw new Error(`${run} is not a live run; config was not changed`)
      const liveLog = await readText(join(root, 'runs', run, 'log.jsonl')) ?? ''
      const claimed = liveLog.split('\n').map((line) => {
        try { return JSON.parse(line) as { kind?: unknown; lane?: unknown } } catch { return {} }
      }).find((event) => event.kind === 'run.claimed')
      if (lane !== undefined && claimed?.lane !== lane) throw new Error(`${run} is not a live run on lane ${lane}; config was not changed`)
      claimedLane = config.lanes.find((item) => item.name === claimed?.lane)
    }
    const targetLane = lane === undefined ? undefined : config.lanes.find((item) => item.name === lane)
    if (lane !== undefined && targetLane === undefined) throw new Error(`unknown lane ${lane}`)
    if (lane !== undefined && targetLane?.weekly !== undefined) {
      throw new Error(`lane ${lane} is controlled by its weekly schedule; edit ${targetLane.weekly.template}`)
    }
    const { change, nextConfig } = updatedConfig(config, poolName, lane, concurrency, cap, before, targetLane)
    const dir = join(root, 'control')
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${Date.now()}-pool-cap-${process.pid}-${randomBytes(4).toString('hex')}.json`)
    const record: ControlFile = { kind: 'pool-cap-change', runId: run ?? null, origin: { kind: 'human', via: 'cli' }, change }
    await writeConfig(nextConfig)
    try {
      await readConfig(folder)
      const created = await repository('controlFile').create(path, record)
      if (!created) throw new Error(`${path}: a file is already there; config was restored`)
    } catch (error) {
      await writeConfig(validateConfig(config))
      throw error
    }
    const runNote = run === undefined ? 'queued for a daemon run log.' : `queued for ${run}'s run log.`
    const weeklyNote = claimedLane?.weekly === undefined
      ? 'Restart required for a live regular run to use the new cap.'
      : 'The weekly schedule owns this run’s caps; its template is unchanged.'
    return { code: WRITTEN, stdout: `Updated ${lane === undefined ? `pools.${poolName}.concurrency` : `lanes[${lane}].poolCaps.${poolName}`} to ${lane === undefined ? concurrency : cap}; ${runNote} ${weeklyNote}\n`, stderr: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { code: message.startsWith('usage:') || message.startsWith('set one of') || message.startsWith('--') || message.startsWith('showing') ? USAGE : REFUSED, stdout: '', stderr: `${message}\n` }
  }
}

function updatedConfig(
  config: InstallConfig,
  pool: string,
  lane: string | undefined,
  concurrency: number | undefined,
  cap: number | undefined,
  previousPoolCap: number,
  targetLane: InstallConfig['lanes'][number] | undefined,
): { readonly change: Change; readonly nextConfig: InstallConfig } {
  if (lane === undefined) {
    const previous = config.pools?.[pool]?.concurrency ?? previousPoolCap
    const pools = { ...config.pools, [pool]: { ...(config.pools?.[pool] ?? {}), concurrency: concurrency! } }
    return { change: { pool, previous, next: concurrency! }, nextConfig: validateConfig({ ...config, pools }) }
  }
  if (targetLane === undefined) throw new Error(`unknown lane ${lane}`)
  const previous = targetLane.poolCaps?.[pool] ?? previousPoolCap
  const lanes = config.lanes.map((item) => item.name !== lane ? item : {
    ...item, poolCaps: { ...item.poolCaps, [pool]: cap! },
  })
  return { change: { pool, lane, previous, next: cap! }, nextConfig: validateConfig({ ...config, lanes }) }
}

function positive(value: string | undefined, flag: string): number {
  const number = Number(value)
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) throw new Error(`${flag} needs a positive whole number`)
  return number
}
