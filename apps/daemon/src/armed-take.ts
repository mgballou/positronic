/**
 * **The claim takes the lane's armed overrides**.
 *
 * A run that claims a lane reads the lane's armings in
 * `<instance state>/armed/`. One armed for this run's night, or for the lane's
 * next run, is logged as `week.override_set on:true` with the arming's origin
 * and `armed` mark, so the log says who set it and that it was said ahead. One
 * armed for a night that has gone is logged as `week.override_expired`. Each
 * settled file moves to `armed/archive/<run>/`; the rest stay.
 *
 * A claim that finds a taken arming still in place (a crash between the log
 * line and the archive) sees its mark in the log of the run that took it, this
 * one or an earlier run on the lane, and only archives it under that run. So the
 * override is not turned on a second time, by a restart or by a later run.
 */

import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { Event, EventDraft, EventId, Instant } from '../../../packages/deciding/src/index.js'
import { instant, percent } from '../../../packages/deciding/src/index.js'
import { archiveArmed, readArmed, readText, settleArmed } from '../../../packages/runtime/src/index.js'
import type { Armed } from '../../../packages/runtime/src/index.js'
import { originFrom } from './inputs.js'

type ArmedLog = {
  append(draft: EventDraft): Promise<Event>
  events(): Promise<readonly Event[]>
}

/**
 * The night a run id names, as `YYYY-MM-DD`, for a lane's own run. A run
 * started by name (`--run`) or by the weekly scheduler is no night: `null`.
 */
export function nightOfRun(run: string, lane: string, named: boolean): string | null {
  if (named) return null
  const match = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(run)
  return match !== null && match[2] === lane ? match[1] ?? null : null
}

const markOf = (arming: Armed): { readonly night: string | null; readonly at: Instant } => ({
  night: arming.record.night,
  at: instant(Date.parse(arming.record.armedAt)),
})

const alreadyTaken = (events: readonly Event[], arming: Armed): boolean => {
  const mark = markOf(arming)
  return events.some((event) =>
    event.kind === 'week.override_set' && event.armed !== undefined &&
    event.armed.night === mark.night && event.armed.at === mark.at)
}

/** The events on the whole lines of a run's log. A line a crash cut short was never an event. */
const eventsIn = (log: string): readonly Event[] => log.split('\n').flatMap((line) => {
  try {
    const event: unknown = JSON.parse(line)
    return typeof event === 'object' && event !== null && 'kind' in event ? [event as Event] : []
  } catch {
    return []
  }
})

/**
 * The override lines of every other run of `lane`, by run id. The runs sit
 * beside the armed folder in the instance's state. Read only: opening a
 * sibling's log would repair it.
 */
async function otherRuns(dir: string, lane: string, run: string): Promise<ReadonlyMap<string, readonly Event[]>> {
  const runs = join(dirname(dir), 'runs')
  const entries = await readdir(runs, { withFileTypes: true })
  const found = new Map<string, readonly Event[]>()
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === run) continue
    const events = eventsIn(await readText(join(runs, entry.name, 'log.jsonl')) ?? '')
    if (!events.some((event) => event.kind === 'run.claimed' && String(event.lane) === lane)) continue
    found.set(entry.name, events.filter((event) => event.kind === 'week.override_set'))
  }
  return found
}

/** Settle `lane`'s armings for `run`, logging each one taken or expired after `causedBy`. */
export async function takeArmedAtClaim(input: {
  readonly log: ArmedLog
  readonly dir: string
  readonly lane: string
  readonly run: string
  readonly night: string | null
  readonly at: Instant
  readonly causedBy: EventId | null
}): Promise<{ readonly taken: number; readonly expired: number }> {
  const { armed } = await readArmed(input.dir, input.lane)
  if (armed.length === 0) return { taken: 0, expired: 0 }
  const settled = settleArmed(armed, input.night)
  if (settled.take.length + settled.expire.length === 0) return { taken: 0, expired: 0 }
  const events = await input.log.events()
  const others = await otherRuns(input.dir, input.lane, input.run)
  /** The run whose log already says it took `arming`, or `null` when none does. */
  const takerOf = (arming: Armed): string | null =>
    alreadyTaken(events, arming) ? input.run : [...others].find(([, theirs]) => alreadyTaken(theirs, arming))?.[0] ?? null
  let taken = 0
  let expired = 0
  for (const arming of settled.take) {
    const taker = takerOf(arming)
    if (taker === null) {
      const { pct } = arming.record
      await input.log.append({
        kind: 'week.override_set',
        on: true,
        armed: markOf(arming),
        ...(pct === undefined ? {} : { pct: percent(pct) }),
        at: input.at,
        origin: originFrom(arming.record.origin),
        causedBy: input.causedBy,
      })
      taken += 1
    }
    await archiveArmed(input.dir, taker ?? input.run, arming)
  }
  for (const arming of settled.expire) {
    const taker = takerOf(arming)
    if (taker === null) {
      await input.log.append({
        kind: 'week.override_expired',
        armed: markOf(arming),
        at: input.at,
        origin: originFrom(arming.record.origin),
        causedBy: input.causedBy,
      })
      expired += 1
    }
    await archiveArmed(input.dir, taker ?? input.run, arming)
  }
  return { taken, expired }
}
