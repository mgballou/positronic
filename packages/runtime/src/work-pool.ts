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
      condition.kind === 'after' || condition.kind === 'after-pass' ? condition.tasks : [],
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

type AdmissionRow = Pick<QueueRow, 'id' | 'project' | 'selfWork' | 'prFollowUp'>
  & { readonly resumeOf?: string }

function rowLimits(lane: QueueLane) {
  const shares = lane.share ?? lane.shares
  const cap = lane.selfWorkCapPct ?? ('at' in lane ? 10 : undefined)
  const limits = Object.entries(shares ?? {}).map(([project, pct]) => ({
    pct, selfWork: false, matches: (row: AdmissionRow) => row.project === project,
    why: `project ${project} exceeds its ${pct}% row share`,
  }))
  if (cap !== undefined) limits.push({
    pct: cap, selfWork: true, matches: row => row.selfWork === true, why: `self-work exceeds the ${cap}% row cap`,
  })
  return limits
}

function outsideOnly(row: AdmissionRow, lane: Lane): string | null {
  return lane.only && (!row.project || !lane.only.includes(row.project))
    ? `project is outside lane ${lane.name}'s only list` : null
}

/**
 * The most rows that fit the given room. Each project has its own room and all
 * self-work shares one. Ordinary rows go first because they leave that shared
 * room free, so no other choice fits more rows.
 */
function rowsThatFit(
  ordinary: readonly number[], selfWork: readonly number[], room: readonly number[], selfWorkRoom: number,
): number {
  let taken = 0
  let selfWorkTaken = 0
  for (const [project, space] of room.entries()) {
    const first = Math.min(ordinary[project]!, space)
    taken += first
    selfWorkTaken += Math.min(selfWork[project]!, space - first)
  }
  return taken + Math.min(selfWorkTaken, selfWorkRoom)
}

/**
 * Hold as few candidates as the lane's percentages allow, judging them together
 * because one row can make room for another. Among selections of that size the
 * earlier rows win. The run's admissions count even after they leave the queue.
 * An admission already over a limit holds only the rows that limit counts.
 *
 * A review or fix of a pull request is outside every project share, as a row and
 * as part of the total, so no share stops the review of the run's own work. The
 * self-work cap counts it like any other row, and where a fix of self-work and
 * a queued row compete for its last place, the fix takes it.
 */
export function laneRowRefusals(
  rows: readonly AdmissionRow[], lane: InstanceLane, admitted: readonly AdmissionRow[] = [],
): Map<string, string> {
  const held = new Map<string, string>()
  const known = new Set(admitted.map(row => row.id))
  const eligible = rows.filter(row => {
    const why = known.has(row.id) ? 'already admitted in this run, use a new task ID' : outsideOnly(row, lane)
    if (why !== null) held.set(row.id, why)
    return why === null
  })
  // A continuation retries work already counted under its original admission.
  const admissions = admitted.filter(row => row.resumeOf === undefined)
  // Older logs omitted the flag even for self-work. Only offer space that
  // exists under every possible classification of those admissions.
  const unknown = admissions.filter(row => row.selfWork === undefined).length
  const shared = admissions.filter(row => !row.prFollowUp)
  const queued = eligible.filter(row => !row.prFollowUp)
  const followUps = eligible.filter(row => row.prFollowUp)
  // Nothing holds a follow-up that is not self-work, so the cap counts it from the start.
  const free = followUps.filter(row => row.selfWork !== true).length
  const limits = rowLimits(lane).map(limit => ({
    ...limit,
    admitted: (limit.selfWork ? admissions : shared).filter(limit.matches).length + (limit.selfWork ? unknown : 0),
    rows: limit.selfWork ? admissions.length + free : shared.length,
    why: limit.selfWork && unknown > 0
      ? `cannot verify the ${limit.pct}% row cap because earlier admissions lack self-work flags` : limit.why,
  }))
  const projects = limits.filter(limit => !limit.selfWork)
  const cap = limits.find(limit => limit.selfWork)
  // `fixes` self-work follow-ups hold places under the cap and add to its total.
  const spaceAt = (limit: typeof limits[number], size: number, fixes = 0) => Math.max(0,
    Math.floor(limit.pct * (limit.rows + (limit.selfWork ? fixes : 0) + size) / 100)
    - limit.admitted - (limit.selfWork ? fixes : 0))
  // The last place is for rows whose project has no share.
  const roomAt = (size: number) => [...projects.map(limit => spaceAt(limit, size)), Infinity]
  const selfWorkRoomAt = (size: number, fixes: number) => cap === undefined ? Infinity : spaceAt(cap, size, fixes)

  const ordinary = [...projects, null].map(() => 0)
  const selfWork = [...ordinary]
  const candidates = queued.map(row => {
    const at = projects.findIndex(limit => limit.matches(row))
    const project = at === -1 ? projects.length : at
    const counts = row.selfWork === true ? selfWork : ordinary
    counts[project]! += 1
    return { row, project, counts }
  })
  /** The most queued rows that fit beside `fixes`, or -1 when the cap cannot take that many fixes. */
  const sizeBeside = (fixes: number): number => {
    for (let size = candidates.length; size >= 0; size -= 1) {
      const short = cap !== undefined && fixes > 0 &&
        Math.floor(cap.pct * (cap.rows + fixes + size) / 100) < cap.admitted + fixes
      if (!short && rowsThatFit(ordinary, selfWork, roomAt(size), selfWorkRoomAt(size, fixes)) >= size) return size
    }
    return -1
  }
  const selfFixes = followUps.filter(row => row.selfWork === true)
  let fixes = 0
  let size = sizeBeside(0)
  for (let count = 1; count <= selfFixes.length; count += 1) {
    const beside = sizeBeside(count)
    if (beside >= 0 && beside + count >= size + fixes) [fixes, size] = [count, beside]
  }

  // Take each row in order when the rows after it can still fill the selection.
  const room = roomAt(size)
  let selfWorkRoom = selfWorkRoomAt(size, fixes)
  let needed = size
  const over: AdmissionRow[] = []
  for (const { row, project, counts } of candidates) {
    counts[project]! -= 1
    const uses = counts === selfWork ? 1 : 0
    if (needed > 0 && room[project]! > 0 && selfWorkRoom >= uses) {
      room[project]! -= 1
      if (rowsThatFit(ordinary, selfWork, room, selfWorkRoom - uses) >= needed - 1) {
        selfWorkRoom -= uses
        needed -= 1
        continue
      }
      room[project]! += 1
    }
    over.push(row)
  }

  // The selection is as large as it can be, so one more row breaks a limit that counts it.
  const excess = new Set(over)
  const kept = queued.filter(row => !excess.has(row))
  const full = limits.filter(limit => kept.filter(limit.matches).length >= spaceAt(limit, size + 1, fixes))
  for (const row of over) held.set(row.id, full.find(limit => limit.matches(row))!.why)
  for (const row of selfFixes.slice(fixes)) held.set(row.id, cap!.why)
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
    const shared = laneRows.filter((row) => !row.prFollowUp)
    for (const limit of rowLimits(lane)) {
      const counted = limit.selfWork ? laneRows : shared
      if (counted.filter(limit.matches).length * 100 > limit.pct * counted.length) {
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
