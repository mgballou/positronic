import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { LaneListSchema, LaneQueueSchema, QueueRowSchema } from '@positronic/records'
import { queueRowLoadWhy, queueWaitRefusals, whyNotAnAgentName } from '@positronic/deciding'
import { laneQueueViolations, readMetadata, readText } from '@positronic/runtime'

import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import type { MachineLocks } from '../../../packages/locks/src/index.js'
import { committedEvents } from '../../../packages/store/src/index.js'
import { laneClaimResource } from '../../daemon/src/claim.js'
import { queueAdmissions } from '../../daemon/src/queue-admissions.js'
import { finishedHandoffs } from '../../daemon/src/handoff-rows.js'
import { completionIds, runReads } from '../../daemon/src/queue-loader.js'
import { activeRuns } from './active-run.js'
import { stateDir } from './control.js'
import { directoryRefusals, readQueueFolder } from './adopt-queues.js'
import type { LiveAdmissions } from './adopt-queues.js'
import { readConfig } from './install-config.js'
import type { Result } from './control.js'

const usage = 'usage: positronic queue check <queue-file> [--lanes <lanes-file> [--window-minutes <minutes>]]\n'

type QueueRow = ReturnType<typeof QueueRowSchema.parse>

const modelOf = (row: QueueRow): string | null => {
  const agents = Array.isArray(row.agent) ? row.agent : row.agent === undefined ? [] : [row.agent]
  return agents.find(agent => agent.model !== undefined)?.model ?? null
}

const familyOf = (row: QueueRow, lane: (typeof LaneListSchema)['_output'][number]): string | null => {
  const override = row.routingOverride?.family
  if (override !== undefined && lane.familyCaps?.[override] !== undefined) return override
  const model = modelOf(row)
  if (model === null) return null
  return lane.modelFamilies?.find(family => family.models.some(candidate => model.startsWith(candidate.id)))?.family ?? null
}

const checkDepth = (rows: readonly QueueRow[], lanes: (typeof LaneListSchema)['_output'], windowMinutes: number): Result => {
  const lines: string[] = []
  let failed = false
  for (const lane of lanes) {
    const laneRows = rows.filter(row => row.lane === lane.name)
    for (const [family, slots] of Object.entries(lane.familyCaps ?? {})) {
      if (slots === 0) continue
      const familyRows = laneRows.filter(row => familyOf(row, lane) === family)
      const locks = new Set(familyRows.flatMap(row => row.lock === null ? [] : [row.lock]))
      const hasUnlockedRows = familyRows.some(row => row.lock === null)
      const effectiveSlots = familyRows.length === 0
        ? slots
        : Math.min(slots, locks.size + (hasUnlockedRows ? slots : 0))
      const capacity = effectiveSlots * windowMinutes
      const plannedMinutes = familyRows.reduce((total, row) => total + row.minutes, 0)
      const modelFamily = lane.modelFamilies?.find(declaration => declaration.family === family)
      const isClaude = family.toLowerCase().includes('claude') ||
        (modelFamily?.models.some(model => model.id.toLowerCase().startsWith('claude-')) ?? false)
      const target = isClaude ? 1 : 2
      const targetMinutes = target * capacity
      const short = Math.max(0, targetMinutes - plannedMinutes)
      if (short > 0) failed = true
      lines.push(short > 0
        ? `${lane.name}/${family}: queue has ${plannedMinutes} planned minutes; needs ${targetMinutes} for ${target}x of ${windowMinutes} minutes (${short} minutes short)`
        : `${lane.name}/${family}: queue has ${plannedMinutes} planned minutes; target ${targetMinutes} for ${target}x of ${windowMinutes} minutes`)
    }
  }
  if (lines.length === 0) return { code: 0, stdout: 'queue depth: no lane family has available slots\n', stderr: '' }
  return { code: failed ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
}

const checked = (refusals: string[]): Result => refusals.length === 0
  ? { code: 0, stdout: 'Queue is valid.\n', stderr: '' }
  : { code: 1, stdout: `${refusals.join('\n')}\n`, stderr: '' }

const checkRows = (items: readonly unknown[]) => {
  const refusals: string[] = []
  const loaded: QueueRow[] = []
  for (const [index, raw] of items.entries()) {
    const row = typeof raw === 'object' && raw !== null ? raw : {}
    const rawId = 'id' in row && typeof row.id === 'string' ? row.id : `row-${index + 1}`
    const badName = whyNotAnAgentName(rawId)
    if (badName !== null) {
      refusals.push(`queue.rowRefused ${rawId}: ${badName}`)
      continue
    }

    const parsed = QueueRowSchema.safeParse(raw)
    if (!parsed.success) {
      refusals.push(`queue.rowRefused ${rawId}: ${parsed.error.message}`)
      continue
    }
    const why = queueRowLoadWhy(parsed.data)
    if (why !== null) refusals.push(`queue.rowRefused ${rawId}: ${why}`)
    else loaded.push(parsed.data)
  }
  // The run asks about a wait that can never clear once it is stuck; this refuses it as the queue is written.
  refusals.push(...queueWaitRefusals(loaded).map(({ row, why }) => `queue.rowRefused ${row}: ${why}`))
  return { refusals, loaded }
}

async function checkFile(path: string, decoded: unknown): Promise<Result> {
  const dir = dirname(resolve(path))
  const lane = basename(dir)
  const inQueue = basename(dirname(dir)) === 'queue'
  const folder = inQueue ? dirname(dirname(dir)) : dir
  const config = await readMetadata([folder], join(folder, 'positronic.config.json')) === null ? null : await readConfig(folder)
  const lanes = config?.lanes ?? []
  if (!inQueue && typeof decoded === 'object' && decoded !== null && 'rows' in decoded && Array.isArray(decoded.rows)) {
    const { refusals, loaded } = checkRows(decoded.rows)
    if (lanes.length > 0) {
      // Instance family caps govern active seats, not the size of the waiting queue.
      const limits = lanes.map(({ name, at, on, share, shares, only, selfWorkCapPct }) =>
        ({ name, at, on, share, shares, only, selfWorkCapPct }))
      // Older single-lane instances wrote queue.json without a lane on each row.
      const sole = limits.length === 1 ? limits[0] : undefined
      const rows = sole === undefined ? loaded : loaded.map(row => ({ ...row, lane: row.lane ?? sole.name }))
      refusals.push(...laneQueueViolations(rows, limits))
    }
    return checked(refusals)
  }
  const file = inQueue ? `queue/${lane}/${basename(path)}` : basename(path)
  const home = homedir()
  const state = !inQueue || config === null ? null : stateDir(config.name, process.env, home)
  const history = state === null || config === null ? [] : await readLiveAdmissions(config.name, state, home, lanes.map(each => each.name))
  const handoffs = state === null ? undefined : await finishedHandoffs(join(state, 'work', 'handoffs'), await namedRows(folder, [...lanes.map(each => each.name), lane, 'pending']))
  const refusals = await directoryRefusals(folder, lane, file, decoded, home, inQueue, lanes, history, handoffs)
  if (refusals === null) return { code: 1, stdout: '', stderr: 'queue check: invalid queue file: expected rows or a directory queue file\n' }
  return checked(refusals)
}

/** Every row the queue folders name, and every row one waits for. */
async function namedRows(folder: string, lanes: readonly string[]): Promise<ReadonlySet<string>> {
  const files = (await Promise.all([...new Set(lanes)].map(lane => readQueueFolder(folder, lane)))).flat()
  return new Set(files.flatMap(file => 'unreadable' in file ? [] : file.items.flatMap(completionIds)))
}

async function readLiveAdmissions(instance: string, state: string, home: string, lanes: readonly string[]): Promise<LiveAdmissions[]> {
  const locks = machineLocks({ instance, root: defaultLocksRoot(process.env, home) })
  const live = await activeRuns(instance, state, locks)
  return (await Promise.all(live.map(async ({ run, pid }): Promise<LiveAdmissions[]> => {
    try {
      const text = await readText(join(state, 'runs', run, 'log.jsonl'))
      return [admissionsIn(text ?? '', run)]
    } catch (error) {
      const why = `${error instanceof Error ? error.message : String(error)} (live run ${run})`
      const held = await lanesHeldBy(pid, instance, lanes, locks)
      // A run on no lane the config names could be on any of them.
      return (held.length === 0 ? lanes : held).map(lane => ({ lane, unreadable: why }))
    }
  }))).flat()
}

function admissionsIn(log: string, run: string): LiveAdmissions {
  const events = committedEvents(log)
  const claim = events.findLast(event => event.kind === 'run.claimed')
  if (claim?.kind !== 'run.claimed' || !claim.lane) throw new Error('cannot verify lane admissions for a live run without a lane claim')
  const lane = String(claim.lane)
  return {
    lane, admitted: queueAdmissions(events),
    started: events.flatMap(event => event.kind === 'task.started' ? [event.task] : []),
    reads: (item, path) => runReads(item, path, { run, lane }),
  }
}

/** The lanes a live process has claimed, for a run whose log cannot name its own. */
async function lanesHeldBy(pid: number, instance: string, lanes: readonly string[], locks: MachineLocks): Promise<string[]> {
  const held = await Promise.all(lanes.map(async lane =>
    (await locks.holders({ kind: 'resource', resource: laneClaimResource(instance, lane) })).some(holder => holder.pid === pid)))
  return lanes.filter((_, index) => held[index])
}

const checkTaskQueue = async (path: string): Promise<Result> => {
  try {
    const text = await readText(path)
    if (text === null) return { code: 1, stdout: '', stderr: `queue check: missing queue file ${path}\n` }
    return await checkFile(path, JSON.parse(text) as unknown)
  } catch (error) {
    return { code: 1, stdout: '', stderr: `queue check: ${String(error)}\n` }
  }
}

/** Check one serialized lane queue against a serialized lane configuration. */
export const queueCheck = async (args: readonly string[]): Promise<Result> => {
  if (args.length === 1 && args[0] !== undefined) return checkTaskQueue(args[0])
  const depthMode = args.length === 5 && args[3] === '--window-minutes'
  if ((args.length !== 3 && !depthMode) || args[1] !== '--lanes' || args[0] === undefined || args[2] === undefined) {
    return { code: 2, stdout: '', stderr: usage }
  }
  const windowMinutes = depthMode ? Number(args[4]) : null
  if (depthMode && (!Number.isSafeInteger(windowMinutes) || windowMinutes === null || windowMinutes <= 0)) {
    return { code: 2, stdout: '', stderr: 'queue check: --window-minutes must be a positive integer\n' }
  }

  try {
    const [queueText, lanesText] = await Promise.all([readText(args[0]), readText(args[2])])
    if (queueText === null) return { code: 1, stdout: '', stderr: `queue check: missing queue file ${args[0]}\n` }
    if (lanesText === null) return { code: 1, stdout: '', stderr: `queue check: missing lanes file ${args[2]}\n` }
    const queue = LaneQueueSchema.safeParse(JSON.parse(queueText) as unknown)
    if (!queue.success) {
      return { code: 1, stdout: '', stderr: `queue check: invalid queue file: ${queue.error.message}\n` }
    }

    const lanes = LaneListSchema.safeParse(JSON.parse(lanesText) as unknown)
    if (!lanes.success) {
      return { code: 1, stdout: '', stderr: `queue check: invalid lanes file: ${lanes.error.message}\n` }
    }
    const violations = laneQueueViolations(queue.data.rows, lanes.data)

    const { refusals, loaded: rows } = checkRows(queue.data.rows)
    if (refusals.length > 0) return checked(refusals)
    if (depthMode && windowMinutes !== null) {
      const depthResult = checkDepth(rows, lanes.data, windowMinutes)
      if (violations.length > 0) {
        return { code: 1, stdout: `${violations.join('\n')}\n${depthResult.stdout}`, stderr: '' }
      }
      return depthResult
    }

    if (violations.length > 0) return { code: 1, stdout: `${violations.join('\n')}\n`, stderr: '' }
    return { code: 0, stdout: 'Queue is valid.\n', stderr: '' }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `queue check: ${String(error)}\n` }
  }
}
