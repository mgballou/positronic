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
 * A restart that finds a taken arming still in place (a crash between the log
 * line and the archive) sees its mark already in the log and only archives it,
 * so the override is not turned on a second time after a restore.
 */

import type { Event, EventDraft, EventId, Instant } from '../../../packages/deciding/src/index.js'
import { instant, percent } from '../../../packages/deciding/src/index.js'
import { archiveArmed, readArmed, settleArmed } from '../../../packages/runtime/src/index.js'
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
  const events = settled.take.length === 0 ? [] : await input.log.events()
  let taken = 0
  for (const arming of settled.take) {
    if (!alreadyTaken(events, arming)) {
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
    await archiveArmed(input.dir, input.run, arming)
  }
  for (const arming of settled.expire) {
    await input.log.append({
      kind: 'week.override_expired',
      armed: markOf(arming),
      at: input.at,
      origin: originFrom(arming.record.origin),
      causedBy: input.causedBy,
    })
    await archiveArmed(input.dir, input.run, arming)
  }
  return { taken, expired: settled.expire.length }
}
