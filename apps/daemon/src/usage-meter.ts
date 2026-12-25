/**
 * **The daemon's usage meter: what each running pane's status line last wrote,
 * marked with the pane's own state.**
 *
 * A Claude Code status line can write down the payload it is handed, one file
 * per pane named for it (`w4R:p1` writes `w4R-p1.json`), in the status drop
 * (`CLAUDE_STATUSLINE_DIR`, then `$HOME/.claude/statusline`). Until this file nothing in the daemon read it,
 * and nothing in any `src/` set `WindowReading.paneState`, so the core's rule
 * that an idle pane's figure is not a live one (`weekReading`, `raiseHigh`)
 * had nothing to act on.
 *
 * A payload with no five-hour block is a pane with nothing live to say, and
 * makes no reading. But a drop file outlives the turn that wrote it: a pane
 * that stopped repainting keeps its last payload on disk, five-hour block and
 * all, with a figure that may be far from what the working panes read. So the
 * file alone does not say whether its pane is working. Herdr does, and this
 * marks each reading with what herdr said this tick.
 *
 * One tick appends at most a `window.read` and the weekly line `observeWeek`
 * chooses, and only when what the panes say has changed: the loop ticks every
 * second, and an unchanged reading is not news.
 */

import { join } from 'node:path'

import { claudeCodeWindows } from '../../../packages/deciding/src/adapters/claude-code.js'
import type { EventDraft, Instant, PaneId, RunState, WindowReading } from '../../../packages/deciding/src/index.js'
import { clockFace, instant, percent } from '../../../packages/deciding/src/primitives.js'
import type { Zone } from '../../../packages/deciding/src/primitives.js'
import { wallAt } from '../../../packages/deciding/src/window.js'
import { readText } from '../../../packages/runtime/src/index.js'
import { observeWeek } from '../../cli/src/observe-reissue.js'

/** What herdr said about a pane this tick. */
export type PaneState = 'working' | 'idle'

/** Where the status line drops its payloads: `CLAUDE_STATUSLINE_DIR`, then `$HOME/.claude/statusline`. */
export function statusDropDir(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const named = env['CLAUDE_STATUSLINE_DIR']?.trim()
  return named === undefined || named === '' ? join(home, '.claude', 'statusline') : named
}

const PART = /^[A-Za-z0-9_]+$/

/**
 * The drop file a pane's status line writes: `w4R:p1` → `w4R-p1.json`, the
 * name the old engine's status line used. `null` for a pane id of any other
 * shape, which no status line names and which must not reach a path.
 */
export function dropNameOf(pane: PaneId): string | null {
  const parts = String(pane).split(':')
  const [left, right] = parts
  if (parts.length !== 2 || left === undefined || right === undefined) return null
  return PART.test(left) && PART.test(right) ? `${left}-${right}.json` : null
}

/** A drop file read through the runtime; a missing or unreadable one is no reading. */
export const dropReader = (dir: string) => async (pane: PaneId): Promise<string | null> => {
  const name = dropNameOf(pane)
  if (name === null) return null
  try {
    return await readText(join(dir, name))
  } catch {
    return null
  }
}

/** `2:00pm` for an instant, as a status bar paints it in the run's zone. */
function faceOf(at: Instant, zone: Zone): string {
  const { hour, minute } = wallAt(at, zone)
  const twelve = hour % 12 === 0 ? 12 : hour % 12
  return `${String(twelve)}:${String(minute).padStart(2, '0')}${hour < 12 ? 'am' : 'pm'}`
}

const bounded = (value: number) => percent(Math.min(100, Math.max(0, value)))

/**
 * One pane's payload as a `WindowReading`, marked with the state herdr gave
 * the pane. `null` when the text is no payload, or carries no five-hour block
 * with a reset: a reading needs a figure and a face, and a payload without the
 * block is a pane that has nothing live to say. `null` too when that reset has
 * passed: the file describes a window that is gone, and its face would
 * resolve to tomorrow's and pass for current. A weekly block whose own reset
 * has passed is dropped the same way, and the five-hour figure is kept.
 */
export function payloadReading(
  payload: string,
  pane: PaneId,
  paneState: PaneState,
  at: Instant,
  zone: Zone,
): WindowReading | null {
  const windows = claudeCodeWindows(payload)
  const five = windows?.fiveHour ?? null
  if (windows === null || five === null || five.resetAt === null) return null
  const resetAt = instant(five.resetAt)
  if (resetAt <= at) return null
  const week = windows.week === null || (windows.week.resetAt !== null && instant(windows.week.resetAt) <= at) ? null : windows.week
  return {
    kind: 'reading',
    percent: bounded(five.percent),
    resetFace: clockFace(faceOf(resetAt, zone)),
    resetAt,
    weekPercent: week === null ? null : bounded(week.percent),
    weekResetAt: week === null || week.resetAt === null ? null : instant(week.resetAt),
    instrument: 'payload',
    readAt: at,
    source: pane,
    paneState,
  }
}

/** A reading's content without `readAt`, so a tick that read the same thing is not a change. */
const contentOf = (readings: readonly WindowReading[]): string =>
  JSON.stringify(readings.map((r) => (r.kind === 'reading' ? { ...r, readAt: undefined } : r)))

export type MeterInput = {
  readonly state: RunState
  /** The panes herdr answered for this tick, and whether each was working. */
  readonly panes: ReadonlyMap<PaneId, PaneState>
  readonly readDrop: (pane: PaneId) => Promise<string | null>
  readonly now: Instant
  readonly append: (event: EventDraft) => Promise<unknown>
  /** Observed weekly resets already reported as moved this session. */
  readonly resetMovedSaid: Set<Instant>
  /** The night's spend, which each task pane's payload is noted into. */
  readonly spend?: NightSpend
}

/**
 * Read every observed pane's drop and append what changed: a `window.read`
 * when the readings differ from the run's, then the weekly line.
 * Returns how many lines it appended.
 */
export async function meterUsage(input: MeterInput): Promise<number> {
  const { state, now } = input
  const readings: WindowReading[] = []
  for (const [pane, paneState] of input.panes) {
    const payload = await input.readDrop(pane)
    if (payload === null) continue
    const cost = sessionCostOf(payload)
    if (cost !== null) input.spend?.note(cost, { chat: false, whole: true })
    const reading = payloadReading(payload, pane, paneState, now, state.zone)
    if (reading !== null) readings.push(reading)
  }
  let appended = 0
  const changed = contentOf(readings) !== contentOf(state.readings)
  if (changed) {
    await input.append({ at: now, kind: 'window.read', readings })
    appended += 1
  }
  const week = observeWeek({
    readings, previous: state.week, plan: state.weekPlan, zone: state.zone, now, resetMovedSaid: input.resetMovedSaid,
  })
  /** A refused figure leaves the run's week as it was, so it would be refused again every tick. */
  const lines = week.lines.filter((line) => changed || line.kind !== 'week.read_rejected')
  for (const line of lines) await input.append(line)
  for (const observed of week.resetMovedSaid) input.resetMovedSaid.add(observed)
  return appended + lines.length
}

/** What one Claude Code session has spent so far, as its payload's `cost.total_cost_usd` says. */
export type SessionCost = { readonly session: string; readonly dollars: number }

export function sessionCostOf(payload: string): SessionCost | null {
  const parsed = statusPayload(payload)
  return parsed === null ? null : sessionCost(parsed)
}

export function statusPayload(payload: string): Record<string, unknown> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return null
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
}

export function sessionCost(parsed: Record<string, unknown>): SessionCost | null {
  const { session_id: session, cost } = parsed as { session_id?: unknown; cost?: { total_cost_usd?: unknown } }
  const dollars = typeof cost === 'object' && cost !== null ? cost.total_cost_usd : undefined
  if (typeof session !== 'string' || session.trim() === '' || typeof dollars !== 'number' || !Number.isFinite(dollars) || dollars < 0) return null
  return { session, dollars }
}

/**
 * **The night's spend, by session, read off the status lines.** The chat
 * pane's share is the measure `desk_cost.py` takes: what the chat spent over
 * everything spent, tasks and the run pane included. A session the run
 * started (a task pane) counts whole; one that was open before the run (the
 * chat, the run pane) counts from its first reading. Held in memory, so a
 * daemon restart counts from the restart.
 */
export class NightSpend {
  readonly #sessions = new Map<string, { readonly chat: boolean; readonly task: boolean; readonly from: number; to: number }>()

  note(cost: SessionCost, how: { readonly chat: boolean; readonly whole: boolean }): void {
    const known = this.#sessions.get(cost.session)
    if (known === undefined) {
      this.#sessions.set(cost.session, { chat: how.chat, task: how.whole, from: how.whole ? 0 : cost.dollars, to: cost.dollars })
    } else known.to = Math.max(known.to, cost.dollars)
  }

  /** Whether a task pane has spent anything: until one has, there is no night to take a share of. */
  taskSpent(): boolean {
    return [...this.#sessions.values()].some((session) => session.task && session.to > session.from)
  }

  /** The chat pane's share of the spend, from 0 to 1; `null` while nothing has been spent. */
  share(): number | null {
    let chat = 0
    let all = 0
    for (const session of this.#sessions.values()) {
      const spent = session.to - session.from
      all += spent
      if (session.chat) chat += spent
    }
    return all > 0 ? chat / all : null
  }
}

/** The default for `chat.spendShare`: `DESK_CEILING` in the first instance's `desk_cost.py`. */
export const DEFAULT_CHAT_SPEND_SHARE = 0.35

/**
 * Note the chat pane's and the run pane's payloads into the night's spend, and
 * say once, with `desk.share_passed`, the first tick the chat's share passes
 * `limit`. Returns how many lines it appended.
 */
export async function meterChatShare(input: {
  readonly state: RunState
  readonly spend: NightSpend
  readonly chat: string | null
  readonly others: readonly (string | null)[]
  readonly limit: number
  readonly now: Instant
  readonly append: (event: EventDraft) => Promise<unknown>
}): Promise<number> {
  const note = (payload: string | null, chat: boolean) => {
    const cost = payload === null ? null : sessionCostOf(payload)
    if (cost !== null) input.spend.note(cost, { chat, whole: false })
  }
  note(input.chat, true)
  for (const other of input.others) note(other, false)
  const share = input.spend.share()
  if (share === null || share <= input.limit || (input.state.deskShare ?? null) !== null) return 0
  await input.append({ at: input.now, kind: 'desk.share_passed', share, limit: input.limit })
  return 1
}
