/**
 * **What governs each pending row's budget — pool readings or the seven-day week.**
 *
 * `poolBudgetsGovern` decides admission row by row: a row whose every reachable
 * pool carries a budget meters itself against that pool's ceiling, while a row
 * with an unmetered link (or no `pools` table) is still governed by the global
 * seven-day cap. Lane prompts carry one `{governs}` slot built here so a
 * Codex-only queue sees only its own pool's headroom with no seven-day figure,
 * and a mixed queue names the week only for the rows it still governs.
 */

import type { PoolsConfig } from './config.js'
import { ancestorPools, poolBudgetsGovern } from './decide.js'
import type { RunState } from './event.js'
import { queueView } from './event.js'
import { codexAccountLine, overPoolBudget, poolHeadroom, poolHeadroomLine, readingForPool } from './pool-budget.js'
import type { Instant, TaskId, Zone } from './primitives.js'
import { isBenched, pinnedChainFor, poolFor } from './task-agent.js'
import { dayIndexOf, nextWeekResetAt, weekCapFor, weekForRun } from './week.js'
import { wallAt } from './window.js'

const pad = (n: number): string => String(n).padStart(2, '0')

const formatWall = (at: Instant, zone: Zone): string => {
  const w = wallAt(at, zone)
  return `${w.year}-${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}`
}

const formatPct = (pct: number): string => String(Math.round(pct * 100) / 100)

const poolLine = (pool: string, state: RunState, now: Instant): string => {
  const budget = state.pools?.[pool]?.budget
  const reading = readingForPool(pool, state.poolReadings, state.pools, now)
  const headroom = poolHeadroom(budget, reading)
  const reason = reading?.shape === 'window' && reading.held !== undefined && (headroom.kind === 'over' || headroom.kind === 'overdrawn')
    ? ` (${reading.held === 'day-share' ? "day's share" : reading.held})` : ''
  return poolHeadroomLine(pool, headroom) + reason
}

const weekClause = (state: RunState, now: Instant): string => {
  const anchor = state.startedAt ?? now
  const runWeek = weekForRun(state, now)
  const reading = runWeek.reading === null ? 'unread' : `${runWeek.reading.percent}%`
  const cap = weekCapFor(state, now)
  const capText = cap === null ? 'none' : `${formatPct(cap)}%`
  const day = dayIndexOf(anchor, state.weekPlan, state.zone)
  const resets = formatWall(nextWeekResetAt(anchor, state.weekPlan, state.zone), state.zone)

  const notes: string[] = []
  if (runWeek.reading === null) {
    notes.push('A reading of unread means nothing has painted a weekly figure yet, not zero.')
  }
  if (cap === null) {
    notes.push(
      'A cap of none means nothing has read a weekly figure since this run started, so there is no floor to budget from.',
    )
  }
  if (runWeek.rolledAt !== null) {
    const rolled = formatWall(runWeek.rolledAt, state.zone)
    const nextNote =
      runWeek.after === null
        ? ''
        : ` (Newer reading ${runWeek.after.percent}% belongs to the next window.)`
    notes.push(
      `The seven-day window rolled at ${rolled}; this run keeps the figure from the window it began in.${nextNote}`,
    )
  }
  if (state.weekOverride) {
    notes.push(
      state.weekOverridePct === null
        ? 'The weekly cap is overridden for this run.'
        : `The weekly cap is overridden for this run and held to ${state.weekOverridePct}%.`,
    )
  }

  const noteText = notes.length === 0 ? '' : ` ${notes.join(' ')}`
  return (
    `The week reads ${reading} against a cap of ${capText} for this run; it is day ${day} ` +
    `of seven and the seven-day window resets ${resets}.${noteText} The reading, the ` +
    'day, the cap and the reset are all the seven-day window this run began in, and they ' +
    'do not move under it.'
  )
}

const addTask = (map: Map<string, TaskId[]>, key: string, id: TaskId): void => {
  const existing = map.get(key)
  if (existing === undefined) {
    map.set(key, [id])
  } else if (!existing.includes(id)) {
    existing.push(id)
  }
}

const collectDivergentAncestors = (
  pool: string,
  state: RunState,
  pools: PoolsConfig,
  now: Instant,
  seenPools: ReadonlySet<string>,
  parentChildren: Map<string, string[]>,
): void => {
  const childReading = readingForPool(pool, state.poolReadings, pools, now)
  const childBudget = pools[pool]?.budget
  const childOver = childBudget !== undefined && overPoolBudget(childBudget, childReading)
  const childPercent =
    childReading !== null && childReading.shape === 'window' ? childReading.percent : null

  for (const anc of ancestorPools(pool, pools)) {
    if (seenPools.has(anc)) continue
    const ancBudget = pools[anc]?.budget
    if (ancBudget === undefined) continue
    const ownRaw = state.poolReadings?.[anc]
    if (ownRaw === undefined) continue
    const ancReading = readingForPool(anc, { [anc]: ownRaw }, pools, now)
    if (ancReading === null) continue
    const ancOver = overPoolBudget(ancBudget, ancReading)
    const ancPercent = ancReading.shape === 'window' ? ancReading.percent : null
    if ((ancOver && !childOver) || ancPercent !== childPercent) {
      const children = parentChildren.get(anc)
      if (children === undefined) {
        parentChildren.set(anc, [pool])
      } else if (!children.includes(pool)) {
        children.push(pool)
      }
    }
  }
}

/**
 * **The `{governs}` slot for lane prompts.**
 *
 * Inspects every pending row in `state.queue`, names each reachable pool's
 * reading against its own ceiling, and includes the seven-day week clause only
 * when at least one pending row (or an unpooled/unmetered empty queue) is
 * still governed by it.
 */
export function governsFacts(state: RunState, now: Instant): string {
  const account = state.codexAccount === undefined ? [] : [codexAccountLine(state.codexAccount)]
  const pending = queueView(state)
    .filter((q) => q.kind === 'pending')
    .map((q) => q.task)

  if (pending.length === 0) {
    const pools = state.pools
    const active =
      pools === undefined ? [] : Object.keys(pools).filter((name) => !isBenched(name, pools))
    if (pools !== undefined && active.length > 0 && active.every((n) => pools[n]?.budget !== undefined)) {
      const lines = active.map((pool) => `- ${poolLine(pool, state, now)}`)
      return ['No pending rows. Configured pool budgets:', ...lines, ...account].join('\n')
    }
    return [`No pending rows. ${weekClause(state, now)}`, ...account].join('\n')
  }

  const fallbackKind = state.taskKind ?? 'claude'
  const poolTasks = new Map<string, TaskId[]>()
  const weekRows: TaskId[] = []
  const unrunnableRows: TaskId[] = []

  for (const task of pending) {
    const chain = pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools)
    if (chain.length === 0) {
      unrunnableRows.push(task.id)
      continue
    }

    const rowPools: string[] = []
    for (const chosen of chain) {
      const pool = poolFor(chosen, chosen.kind ?? fallbackKind)
      if (!rowPools.includes(pool)) rowPools.push(pool)
    }

    const pools = state.pools
    if (pools !== undefined) {
      for (const pool of rowPools) {
        if (pools[pool]?.budget !== undefined) addTask(poolTasks, pool, task.id)
      }
    }

    if (!poolBudgetsGovern(task, state)) {
      weekRows.push(task.id)
    }
  }

  const parentChildren = new Map<string, string[]>()
  if (state.pools !== undefined) {
    const seenPools = new Set(poolTasks.keys())
    for (const pool of seenPools) {
      collectDivergentAncestors(pool, state, state.pools, now, seenPools, parentChildren)
    }
  }

  const sections: string[] = []
  if (poolTasks.size > 0) {
    const header =
      weekRows.length === 0 && unrunnableRows.length === 0
        ? 'Pool budgets govern all pending rows:'
        : 'Pool budgets govern:'
    const lines: string[] = []
    for (const [pool, ids] of poolTasks) {
      lines.push(`- ${poolLine(pool, state, now)} (governs: ${ids.map(String).join(', ')})`)
    }
    for (const [anc, children] of parentChildren) {
      lines.push(`- ${poolLine(anc, state, now)} (parent of: ${children.join(', ')})`)
    }
    sections.push([header, ...lines].join('\n'))
  }

  if (weekRows.length > 0) {
    sections.push(`The seven-day week governs: ${weekRows.map(String).join(', ')}. ${weekClause(state, now)}`)
  }

  if (unrunnableRows.length > 0) {
    sections.push(`No runnable pool for: ${unrunnableRows.map(String).join(', ')}.`)
  }

  return [...sections, ...account].join('\n\n')
}
