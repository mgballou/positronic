import { LaneListSchema, LaneQueueSchema, QueueRowSchema } from '@positronic/records'
import { livenessWriterOf, queueRowLoadWhy, whyNotAnAgentName } from '@positronic/deciding'
import { laneQueueViolations, readText } from '@positronic/runtime'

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

/**
 * Waits in a queue file that can never clear, one line per row: a row inside a
 * ring of `after` edges (itself included), and a row gated on a
 * `var/liveness/<task>.json` marker whose task is not in the file. An `after`
 * naming a row outside the file is left alone, since that row may have run in
 * an earlier file. The run asks the desk about both shapes once it is stuck;
 * this refuses them when the queue is written.
 */
const deadWaits = (rows: readonly QueueRow[]): readonly string[] => {
  const ids = new Set(rows.map(row => row.id))
  const after = new Map(rows.map(row => [
    row.id,
    (row.preconditions ?? []).flatMap(precondition => precondition.kind === 'after' ? precondition.tasks : []),
  ]))
  const reaches = (from: string, target: string, seen: Set<string>): boolean =>
    (after.get(from) ?? []).some(next => next === target || (ids.has(next) && !seen.has(next) && reaches(next, target, seen.add(next))))
  return rows.flatMap(row => {
    if (reaches(row.id, row.id, new Set())) return [`queue.rowRefused ${row.id}: waits in a cycle of \`after\` rows, so it can never start`]
    return (row.preconditions ?? []).flatMap(precondition => {
      if (precondition.kind !== 'file-exists') return []
      const writer = livenessWriterOf({ kind: 'file-exists', glob: precondition.glob })
      return writer === null || ids.has(writer) ? [] : [`queue.rowRefused ${row.id}: waits on ${precondition.glob}, which no row writes`]
    })
  })
}

const checkTaskQueue = async (path: string): Promise<Result> => {
  try {
    const text = await readText(path)
    if (text === null) return { code: 1, stdout: '', stderr: `queue check: missing queue file ${path}\n` }
    const decoded = JSON.parse(text) as unknown
    if (typeof decoded !== 'object' || decoded === null || !('rows' in decoded) || !Array.isArray(decoded.rows)) {
      return { code: 1, stdout: '', stderr: 'queue check: invalid queue file: expected an object with a rows array\n' }
    }

    const refusals: string[] = []
    const loaded: QueueRow[] = []
    for (const [index, raw] of decoded.rows.entries()) {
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
    refusals.push(...deadWaits(loaded))
    if (refusals.length > 0) return { code: 1, stdout: `${refusals.join('\n')}\n`, stderr: '' }
    return { code: 0, stdout: 'Queue is valid.\n', stderr: '' }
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

    if (depthMode && windowMinutes !== null) {
      const rows: QueueRow[] = []
      const refusals: string[] = []
      for (const [index, raw] of queue.data.rows.entries()) {
        const row = typeof raw === 'object' && raw !== null ? raw : {}
        const rawId = 'id' in row && typeof row.id === 'string' ? row.id : `row-${index + 1}`
        const badName = whyNotAnAgentName(rawId)
        const parsed = QueueRowSchema.safeParse(raw)
        if (badName !== null) {
          refusals.push(`queue.rowRefused ${rawId}: ${badName}`)
        } else if (!parsed.success) {
          refusals.push(`queue.rowRefused ${rawId}: ${parsed.error.message}`)
        } else {
          const why = queueRowLoadWhy(parsed.data)
          if (why !== null) refusals.push(`queue.rowRefused ${rawId}: ${why}`)
          else rows.push(parsed.data)
        }
      }
      if (refusals.length > 0) return { code: 1, stdout: `${refusals.join('\n')}\n`, stderr: '' }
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
