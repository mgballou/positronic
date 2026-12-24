import type {
  CostReading,
  Lane,
  LaneQueue,
  PositronicConfig,
  QueueRow,
  WorkRecord,
  WorkState,
} from '@positronic/records'
import { WORK_ORIGINS } from '@positronic/records'
import { familyForModelId, instant } from '@positronic/deciding'
import { RecordRefused, RecordUnreadable } from './errors.js'
import { repository } from './repository.js'

/*
 * The pool's decisions are pure but stay beside the records they guard.
 * `@positronic/deciding` imports no workspace package (lint-enforced), so it
 * cannot take `WorkRecord`, and this package does not depend on it. Moving
 * them needs a deciding-side work shape and a new runtime dependency; see the
 * PR #4 review, S1.
 */

/** The single admission pool and spend ledger for one integration lane. */
export type IntegrationLanePool = {
  readonly lane: string
  readonly budgetDollars: number | null
  readonly records: readonly WorkRecord[]
}

export type PoolAdmission =
  | {
      readonly kind: 'admitted'
      readonly pool: IntegrationLanePool
      readonly spentDollars: number
      readonly remainingDollars: number | null
    }
  | {
      readonly kind: 'refused'
      readonly reason: 'wrong-lane' | 'duplicate' | 'over-budget'
      readonly spentDollars: number
    }

export type PoolUpdate =
  | {
      readonly kind: 'updated'
      readonly pool: IntegrationLanePool
      readonly spentDollars: number
      readonly remainingDollars: number | null
    }
  | {
      readonly kind: 'refused'
      readonly reason: 'unknown-work' | 'cost-went-down' | 'not-allowed'
      readonly spentDollars: number
    }

/** Start the one shared pool for an integration lane. */
export const integrationLanePool = (
  lane: string,
  budgetDollars: number | null,
): IntegrationLanePool => ({ lane, budgetDollars, records: [] })

/**
 * What one record charges the lane: its measured dollars, or while its cost
 * is unknown, its own dollar budget held in reserve. Unknown cost with no
 * budget charges nothing until a reading arrives.
 */
const chargeOf = (record: WorkRecord): number => record.cost.dollars ?? record.budgetDollars ?? 0

/** Sum every admitted origin, including handoffs, against the lane's spend. */
export const laneSpendDollars = (pool: IntegrationLanePool): number =>
  pool.records.reduce((total, record) => total + chargeOf(record), 0)

const familyForModel = (model: string, lane: Lane): { family: string } | { unresolved: string } => {
  const declaredFamily = familyForModelId(model, {
    name: lane.name,
    // The lookup uses only modelFamilies; this adapter snapshot is not recorded.
    source: { identity: `runtime-family-check:${lane.name}`, readAt: instant(0) },
    modelFamilies: (lane.modelFamilies ?? []).map(({ family, models }) => ({
      family,
      models: models.map(({ id, version }) => version === undefined ? { id } : { id, version }),
    })),
  })
  if (declaredFamily !== null) return { family: declaredFamily }

  const family = model.split('@', 1)[0] ?? ''
  return /^[a-z][a-z0-9]*$/.test(family) ? { family } : { unresolved: model }
}

const rowFamilies = (row: QueueRow, lane: Lane): { families: Set<string>; unresolved: string[] } => {
  const agents = row.agent === undefined ? [] : Array.isArray(row.agent) ? row.agent : [row.agent]
  const families = new Set<string>()
  const unresolved: string[] = []
  for (const agent of agents) {
    if (agent.model === undefined) continue
    const result = familyForModel(agent.model, lane)
    if ('family' in result) families.add(result.family)
    else unresolved.push(result.unresolved)
  }
  return { families, unresolved }
}

const canRunTogether = (left: QueueRow, right: QueueRow, rowsById: ReadonlyMap<string, QueueRow>): boolean => {
  if (left.lock !== null && left.lock === right.lock) return false

  const dependsOn = (row: QueueRow, target: string, seen = new Set<string>()): boolean => {
    if (seen.has(row.id)) return false
    seen.add(row.id)
    const dependencies = row.preconditions?.flatMap((condition) =>
      condition.kind === 'after' ? condition.tasks : [],
    ) ?? []
    if (dependencies.includes(target)) return true
    return dependencies.some((dependency) => {
      const parent = rowsById.get(dependency)
      return parent !== undefined && dependsOn(parent, target, seen)
    })
  }

  return !dependsOn(left, right.id) && !dependsOn(right, left.id)
}

const largestConcurrentSet = (
  rows: readonly QueueRow[],
  allRows: readonly QueueRow[] = rows,
  stopAt = Number.POSITIVE_INFINITY,
): number => {
  const rowsById = new Map(allRows.map((row) => [row.id, row]))
  let largest = 0
  const visit = (index: number, selected: QueueRow[]): void => {
    if (largest >= stopAt) return
    if (selected.length + rows.length - index <= largest) return
    if (index === rows.length) {
      largest = Math.max(largest, selected.length)
      return
    }

    const candidate = rows[index]
    if (candidate !== undefined && selected.every((row) => canRunTogether(row, candidate, rowsById))) {
      visit(index + 1, [...selected, candidate])
    }
    visit(index + 1, selected)
  }
  visit(0, [])
  return largest
}

const remainingOf = (pool: IntegrationLanePool, spent: number): number | null =>
  pool.budgetDollars === null ? null : pool.budgetDollars - spent

/**
 * Admit one work record to its lane, refusing cross-lane, duplicate, or
 * over-budget work. Work of unknown cost is refused once the lane has nothing
 * left, because it cannot show it fits.
 */
export const admitWorkRecord = (
  pool: IntegrationLanePool,
  record: WorkRecord,
): PoolAdmission => {
  const spentDollars = laneSpendDollars(pool)
  if (record.integrationLane !== pool.lane) {
    return { kind: 'refused', reason: 'wrong-lane', spentDollars }
  }
  if (pool.records.some((admitted) => admitted.id === record.id)) {
    return { kind: 'refused', reason: 'duplicate', spentDollars }
  }

  const nextSpend = spentDollars + chargeOf(record)
  const budget = pool.budgetDollars
  const unknown = record.cost.dollars === null && record.budgetDollars === undefined
  if (budget !== null && (nextSpend > budget || (unknown && spentDollars >= budget))) {
    return { kind: 'refused', reason: 'over-budget', spentDollars }
  }

  return {
    kind: 'admitted',
    pool: { ...pool, records: [...pool.records, record] },
    spentDollars: nextSpend,
    remainingDollars: remainingOf(pool, nextSpend),
  }
}

const replaceRecord = (
  pool: IntegrationLanePool,
  next: WorkRecord,
): PoolUpdate & { readonly kind: 'updated' } => {
  const nextPool = {
    ...pool,
    records: pool.records.map((record) => (record.id === next.id ? next : record)),
  }
  const spentDollars = laneSpendDollars(nextPool)
  return {
    kind: 'updated',
    pool: nextPool,
    spentDollars,
    remainingDollars: remainingOf(nextPool, spentDollars),
  }
}

/**
 * Record a cost reading against admitted work. Readings are running totals,
 * so one below the last known dollars is refused. Spend past the budget is
 * still recorded, since it was spent; the next admission sees it.
 */
export const recordWorkCost = (
  pool: IntegrationLanePool,
  id: string,
  reading: CostReading,
): PoolUpdate => {
  const spentDollars = laneSpendDollars(pool)
  const record = pool.records.find((admitted) => admitted.id === id)
  if (record === undefined) return { kind: 'refused', reason: 'unknown-work', spentDollars }

  const known = record.cost.dollars
  if (known !== null && (reading.dollars === null || reading.dollars < known)) {
    return { kind: 'refused', reason: 'cost-went-down', spentDollars }
  }

  return replaceRecord(pool, {
    ...record,
    cost: { dollars: reading.dollars, tokens: reading.tokens },
    costReadings: [...(record.costReadings ?? []), reading],
  })
}

/** The moves the one shared lifecycle allows. Terminal statuses have none. */
export const WORK_MOVES: Readonly<Record<WorkState, readonly WorkState[]>> = {
  queued: ['starting', 'stopped'],
  starting: ['working', 'failed', 'stopped'],
  working: ['needs-person', 'done', 'failed', 'stopped'],
  'needs-person': ['working', 'failed', 'stopped'],
  done: [],
  failed: [],
  stopped: [],
}

const TERMINAL: ReadonlySet<WorkState> = new Set(['done', 'failed', 'stopped'])

/**
 * Move admitted work along the shared lifecycle. `starting` stamps the start
 * and a terminal status stamps the finish; any other move is refused.
 */
export const moveWork = (
  pool: IntegrationLanePool,
  id: string,
  state: WorkState,
  at: string,
): PoolUpdate => {
  const spentDollars = laneSpendDollars(pool)
  const record = pool.records.find((admitted) => admitted.id === id)
  if (record === undefined) return { kind: 'refused', reason: 'unknown-work', spentDollars }
  if (!WORK_MOVES[record.state].includes(state)) {
    return { kind: 'refused', reason: 'not-allowed', spentDollars }
  }

  return replaceRecord(pool, {
    ...record,
    state,
    ...(state === 'starting' ? { startedAt: at } : {}),
    ...(TERMINAL.has(state) ? { finishedAt: at } : {}),
  })
}

/** One status line per origin; every origin is listed, even with no work. */
export type OriginStatus = {
  readonly origin: WorkRecord['origin']
  readonly work: number
  readonly active: number
  /** Measured dollars plus any reserve held for work of unknown cost. */
  readonly chargedDollars: number
  readonly unknownCost: number
}

/** The pool's work grouped by origin for the status page. */
export const poolStatus = (pool: IntegrationLanePool): readonly OriginStatus[] =>
  WORK_ORIGINS.map((origin) => {
    const records = pool.records.filter((record) => record.origin === origin)
    return {
      origin,
      work: records.length,
      active: records.filter((record) => !TERMINAL.has(record.state)).length,
      chargedDollars: records.reduce((total, record) => total + chargeOf(record), 0),
      unknownCost: records.filter((record) => record.cost.dollars === null).length,
    }
  })

type InstanceLane = PositronicConfig['lanes'][number]

type QueueLane = Lane & Partial<Pick<InstanceLane, 'at' | 'share'>>

type AdmissionRow = Pick<QueueRow, 'id' | 'project' | 'selfWork'>
  & { readonly resumeOf?: string }

function rowLimits(lane: QueueLane) {
  const shares = lane.share ?? lane.shares
  const cap = lane.selfWorkCapPct ?? ('at' in lane ? 10 : undefined)
  const limits = Object.entries(shares ?? {}).map(([project, pct]) => ({
    pct, matches: (row: AdmissionRow) => row.project === project,
    why: `project ${project} exceeds its ${pct}% row share`,
  }))
  if (cap !== undefined) limits.push({
    pct: cap, matches: row => row.selfWork === true, why: `self-work exceeds the ${cap}% row cap`,
  })
  return limits
}

function outsideOnly(row: AdmissionRow, lane: Lane): string | null {
  return lane.only && (!row.project || !lane.only.includes(row.project))
    ? `project is outside lane ${lane.name}'s only list` : null
}

/** Keep earlier candidates first and count the run's admissions even after they leave the queue. */
export function laneRowRefusals(
  rows: readonly AdmissionRow[], lane: InstanceLane, admitted: readonly AdmissionRow[] = [],
): Map<string, string> {
  const held = new Map<string, string>()
  let remaining = rows.filter(row => {
    const why = outsideOnly(row, lane)
    if (why !== null) held.set(row.id, why)
    return why === null
  })
  const eligible = remaining
  // A continuation retries work already counted under its original admission.
  const admissions = admitted.filter(row => row.resumeOf === undefined)
  const limits = rowLimits(lane).reverse().map(limit => ({
    ...limit, admitted: admissions.filter(limit.matches).length,
  }))
  let previous: number
  do {
    previous = remaining.length
    for (const limit of limits) {
      const total = admissions.length + remaining.length
      let count = limit.admitted
      remaining = remaining.filter(row => {
        if (!limit.matches(row) || ++count * 100 <= limit.pct * total) return true
        held.set(row.id, limit.why)
        return false
      })
    }
  } while (remaining.length < previous)

  // A candidate can fit now that a row counted against a different limit is gone.
  const counts = limits.map(limit => limit.admitted + remaining.filter(limit.matches).length)
  do {
    previous = remaining.length
    for (const row of eligible) {
      if (!held.has(row.id)) continue
      const total = admissions.length + remaining.length + 1
      const increments = limits.map(limit => Number(limit.matches(row)))
      if (limits.every((limit, index) => (counts[index]! + increments[index]!) * 100 <= limit.pct * total)) {
        remaining.push(row)
        held.delete(row.id)
        counts.forEach((count, index) => { counts[index] = count + increments[index]! })
      }
    }
  } while (remaining.length > previous)
  return held
}

/** Return every lane rule that the proposed queue breaks. Shares count rows. */
export const laneQueueViolations = (rows: readonly QueueRow[], lanes: readonly QueueLane[]): string[] => {
  const violations: string[] = []
  const laneNames = new Set<string>()
  for (const lane of lanes) {
    if (laneNames.has(lane.name)) violations.push(`duplicate lane: ${lane.name}`)
    laneNames.add(lane.name)
  }

  for (const row of rows) {
    if (row.lane === undefined && lanes.length > 0) {
      violations.push(`${row.id}: no lane`)
    } else if (row.lane !== undefined && !laneNames.has(row.lane)) {
      violations.push(`${row.id}: unknown lane ${row.lane}`)
    }
  }

  for (const lane of lanes) {
    const laneRows = rows.filter((row) => row.lane === lane.name)
    if (laneRows.length === 0) continue

    for (const row of laneRows) {
      const why = outsideOnly(row, lane)
      if (why !== null) violations.push(`${row.id}: ${why}`)
    }
    for (const limit of rowLimits(lane)) {
      if (laneRows.filter(limit.matches).length * 100 > limit.pct * laneRows.length) {
        violations.push(`${lane.name}: ${limit.why}`)
      }
    }
  }

  const checkedPools = new Set<string>()
  for (const lane of lanes) {
    const pool = lane.pool ?? lane.name
    if (checkedPools.has(pool)) continue
    checkedPools.add(pool)

    const poolLanes = lanes.filter((candidate) => (candidate.pool ?? candidate.name) === pool)
    const poolLaneNames = new Set(poolLanes.map((candidate) => candidate.name))
    const poolRows = rows.filter((row) => row.lane !== undefined && poolLaneNames.has(row.lane))
    const familyRows = new Map<string, QueueRow[]>()
    for (const row of poolRows) {
      const rowLane = poolLanes.find((candidate) => candidate.name === row.lane)
      if (rowLane === undefined) continue
      const { families, unresolved } = rowFamilies(row, rowLane)
      if (rowLane.familyCaps !== undefined || rowLane.expensiveFamilies !== undefined) {
        for (const model of unresolved) {
          violations.push(`${row.id}: unresolved model family for ${model}`)
        }
      }
      for (const family of families) {
        const matching = familyRows.get(family) ?? []
        matching.push(row)
        familyRows.set(family, matching)
      }
    }

    for (const [family, rowsOfFamily] of familyRows) {
      const explicitCaps = poolLanes
        .map((candidate) => candidate.familyCaps?.[family])
        .filter((cap): cap is number => cap !== undefined)
      const cap = explicitCaps.length > 0
        ? Math.min(...explicitCaps)
        : poolLanes.some((candidate) => candidate.expensiveFamilies?.includes(family)) ? 1 : undefined
      if (cap === undefined) continue
      const concurrent = largestConcurrentSet(rowsOfFamily, poolRows, cap + 1)
      if (concurrent > cap) {
        violations.push(`${pool}: model family ${family} may run at least ${concurrent} rows at once; cap is ${cap}`)
      }
    }
  }

  return violations
}

/** A lane queue is admitted only after its cross-row rules pass. */
export const laneQueueRepository = (lanes: readonly QueueLane[]) => {
  const files = repository('laneQueue')
  const check = (path: string, queue: LaneQueue): void => {
    const violations = laneQueueViolations(queue.rows, lanes)
    if (violations.length > 0) throw new RecordRefused(path, violations.join('; '))
  }

  return {
    read: async (path: string): Promise<LaneQueue | null> => {
      const queue = await files.read(path)
      if (queue === null) return null
      const violations = laneQueueViolations(queue.rows, lanes)
      if (violations.length > 0) throw new RecordUnreadable(path, violations.join('; '))
      return queue
    },
    write: async (path: string, queue: LaneQueue): Promise<void> => {
      check(path, queue)
      await files.write(path, queue)
    },
    create: async (path: string, queue: LaneQueue): Promise<boolean> => {
      check(path, queue)
      return files.create(path, queue)
    },
  }
}
