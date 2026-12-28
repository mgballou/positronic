import type { RunId, RunState } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, claudeWindowCeiling, costPerPoint, mins, zone } from '../../../packages/deciding/src/index.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import type { FileEventLog } from '../../../packages/store/src/file-event-log.js'

export type Continuation =
  | { readonly kind: 'new' }
  | { readonly kind: 'open'; readonly state: RunState }
  | { readonly kind: 'ended'; readonly state: RunState }

/**
 * **The zone the panes paint their clocks in: this machine's.** Codex and Claude
 * Code print a reset as a local time with no offset. Read in UTC, an 8:39 PM reset
 * in New York landed on the next afternoon and was thrown away as impossible.
 */
export const machineZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export function seedFor(config: InstallConfig, options: {
  concurrency?: number
  deadline?: import('../../../packages/deciding/src/index.js').Instant | null
  refill?: boolean
  /** The lane's `endsWith`: the pool whose spent line ends the run. */
  endsWith?: string
} = {}) {
  return {
    zone: zone(machineZone()),
    rate: costPerPoint(config.seeds.rate),
    ceiling: claudeWindowCeiling(config.pools, config.seeds.ceiling),
    deadline: options.deadline ?? null,
    concurrency: options.concurrency ?? 1,
    ...(config.pools === undefined ? {} : { pools: config.pools }),
    ...(config.taskAgents === undefined ? {} : { taskAgents: config.taskAgents }),
    ...(config.reviewTiers === undefined ? {} : { reviewTiers: config.reviewTiers }),
    idleSpan: mins(20),
    refill: options.refill ?? false,
    recapWait: mins(10),
    ...(options.endsWith === undefined ? {} : { endsWith: options.endsWith }),
  } as const
}

export async function readContinuation(log: FileEventLog, config: InstallConfig, run: RunId, seed = seedFor(config)): Promise<Continuation> {
  const events = await log.events()
  if (events.length === 0) return { kind: 'new' }
  const state = await log.replay(EMPTY_RUN_STATE(seed))
  if (state.runId !== run) throw new Error(`Run log ${run} belongs to ${state.runId ?? 'no run'}`)
  const lastClaim = events.findLastIndex((event) => event.kind === 'run.claimed')
  const lastEnd = events.findLastIndex((event) => event.kind === 'run.ended')
  return lastEnd > lastClaim ? { kind: 'ended', state } : { kind: 'open', state }
}
