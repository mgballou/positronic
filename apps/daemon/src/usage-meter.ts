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
 * all. On 4 September idle panes held 46, 47 and 48 while working ones read 1
 * and 6. So the file alone does not say whether its pane is working. Herdr
 * does, and this marks each reading with what herdr said this tick.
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
 * resolve to tomorrow's and pass for current.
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
  return {
    kind: 'reading',
    percent: bounded(five.percent),
    resetFace: clockFace(faceOf(resetAt, zone)),
    resetAt,
    weekPercent: windows.week === null ? null : bounded(windows.week.percent),
    weekResetAt: windows.week === null || windows.week.resetAt === null ? null : instant(windows.week.resetAt),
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
    const reading = payloadReading(payload, pane, paneState, now, state.zone)
    if (reading !== null) readings.push(reading)
  }
  if (readings.length === 0) return 0

  let appended = 0
  if (contentOf(readings) !== contentOf(state.readings)) {
    await input.append({ at: now, kind: 'window.read', readings })
    appended += 1
  }
  const week = observeWeek({
    readings, previous: state.week, plan: state.weekPlan, zone: state.zone, now, resetMovedSaid: input.resetMovedSaid,
  })
  for (const line of week.lines) await input.append(line)
  for (const observed of week.resetMovedSaid) input.resetMovedSaid.add(observed)
  return appended + week.lines.length
}
