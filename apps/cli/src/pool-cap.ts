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
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'

export type EffectivePoolCap = { readonly lane: string; readonly pool: string; readonly cap: number; readonly limitedBy: string }

export function effectivePoolCaps(config: InstallConfig): EffectivePoolCap[] {
  const pools = config.pools ?? {}
  const lanes = config.lanes
  const schedulerDefaults = SchedulerCapsSchema.parse({}).pools
  const poolNames = [...new Set([
    ...Object.keys(pools), ...Object.keys(schedulerDefaults),
    ...lanes.flatMap((lane) => Object.keys(lane.poolCaps ?? {})),
  ])]
  return lanes.flatMap((lane) => poolNames.map((pool) => {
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
    return { lane: lane.name, pool, cap, limitedBy }
  }))
}

export function formatPoolCaps(config: InstallConfig): string {
  const caps = effectivePoolCaps(config)
  if (caps.length === 0) return 'No lanes or pools are configured.\n'
  return `${caps.map((item) => `${item.lane}: ${item.pool} ${item.cap} (${item.limitedBy})`).join('\n')}\n`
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
      else if (arg === '--cap') cap = nonnegative(args[++i], '--cap')
      else throw new Error(`usage: positronic pool-cap --folder <instance folder> [--pool <pool> --concurrency <n> | --lane <lane> --pool <pool> --cap <n>] [--run <live run id>]`)
    }
    if (folder === undefined) throw new Error('usage: positronic pool-cap --folder <instance folder> [--pool <pool> --concurrency <n> | --lane <lane> --pool <pool> --cap <n>] [--run <live run id>]')
    const setting = concurrency !== undefined || cap !== undefined
    if (!setting) {
      if (pool !== undefined || lane !== undefined || run !== undefined) throw new Error('showing caps takes no --pool, --lane, or --run')
      return { code: WRITTEN, stdout: formatPoolCaps(await readConfig(folder)), stderr: '' }
    }
    if (pool === undefined || (concurrency !== undefined) === (cap !== undefined)) throw new Error('set one of --concurrency or --cap with --pool')
    const poolName = pool
    if ((concurrency !== undefined && lane !== undefined) || (cap !== undefined && lane === undefined)) throw new Error('--concurrency sets a pool; --cap needs --lane')
    if (run === undefined) throw new Error('setting a cap needs --run <live run id> so the change is recorded in its run log')
    const config = await readConfig(folder)
    const before = config.pools?.[poolName]?.concurrency
    if (before === undefined) throw new Error(`unknown pool ${poolName}`)
    const home = env.HOME ?? homedir()
    const root = stateDir(config.name, env, home)
    const liveRuns = await activeRuns(config.name, root, machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) }))
    if (!liveRuns.some((item) => item.run === run)) throw new Error(`${run} is not a live run; config was not changed`)
    const liveLog = await readText(join(root, 'runs', run, 'log.jsonl')) ?? ''
    const claimed = liveLog.split('\n').map((line) => {
      try { return JSON.parse(line) as { kind?: unknown; lane?: unknown } } catch { return {} }
    }).find((event) => event.kind === 'run.claimed')
    if (lane !== undefined && claimed?.lane !== lane) throw new Error(`${run} is not a live run on lane ${lane}; config was not changed`)
    let change: Change
    if (lane === undefined) {
      change = { pool: poolName, previous: before, next: concurrency! }
      const pools = { ...config.pools!, [poolName]: { ...config.pools![poolName]!, concurrency: concurrency! } }
      await writeConfig({ ...config, pools })
    } else {
      const target = config.lanes.find((item) => item.name === lane)
      if (target === undefined) throw new Error(`unknown lane ${lane}`)
      const previous = target.poolCaps?.[poolName] ?? before
      change = { pool: poolName, lane, previous, next: cap! }
      const lanes = config.lanes.map((item) => item.name !== lane ? item : {
        ...item, poolCaps: { ...item.poolCaps, [poolName]: cap! },
      })
      await writeConfig({ ...config, lanes })
    }
    const dir = join(root, 'control')
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${Date.now()}-pool-cap-${process.pid}-${randomBytes(4).toString('hex')}.json`)
    const record: ControlFile = { kind: 'pool-cap-change', runId: run, origin: { kind: 'human', via: 'cli' }, change }
    const created = await repository('controlFile').create(path, record)
    if (!created) return { code: REFUSED, stdout: '', stderr: `${path}: a file is already there\n` }
    return { code: WRITTEN, stdout: `Updated ${lane === undefined ? `pools.${poolName}.concurrency` : `lanes[${lane}].poolCaps.${poolName}`} to ${lane === undefined ? concurrency : cap}; queued for ${run}'s run log. Restart required for the live run to use the new cap.\n`, stderr: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { code: message.startsWith('usage:') || message.startsWith('set one of') || message.startsWith('--') || message.startsWith('showing') ? USAGE : REFUSED, stdout: '', stderr: `${message}\n` }
  }
}

function positive(value: string | undefined, flag: string): number {
  const number = Number(value)
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) throw new Error(`${flag} needs a positive whole number`)
  return number
}

function nonnegative(value: string | undefined, flag: string): number {
  const number = Number(value)
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 0) throw new Error(`${flag} needs a whole number of zero or more`)
  return number
}
