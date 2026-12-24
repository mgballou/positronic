/** What the run measured: the window, the week, calibration, pools, usage and cost. */

import { calibrateFrom } from '../calibrate.js'
import type { RunState } from '../event.js'
import { raiseHigh, recordReset } from '../headroom.js'
import { sameInstall } from '../usage.js'
import type { EventOf } from './fold.js'
import { withSpend } from './helpers.js'

export function windowRead(state: RunState, base: RunState, event: EventOf<'window.read'>): RunState {
  return {
    ...base,
    readings: event.readings,
    windowHigh: raiseHigh(state.windowHigh ?? null, event.readings, event.at, state.zone),
    windowReset: recordReset(state.windowReset ?? null, event.readings, event.at, state.zone),
  }
}

/**
 * `readAt` is the event's own `at`, which is the daemon's clock at the read
 * — the same rule as `WindowReading.readAt`, and for the same reason: there
 * is nothing inside the figure that says when it was painted.
 *
 * **A reissue folds exactly like a read, `weekAtStart` included, and that
 * was a choice.** The alternative was to move `week` and leave `weekAtStart`
 * alone even when it is still `null`, on the argument that a run should
 * never anchor its floor to a figure that fell. It was not taken, because
 * the case that argument protects does not exist:
 *
 * - Once `weekAtStart` **is** set, a reissue does not move it — the field
 *   is written once, and that rule is what protects a day lane mid-run. Its
 *   floor stays where the run began, the reissued figure reads *below* that
 *   floor, the spend is negative and `overWeekCap` is false. Nothing is
 *   given away.
 * - While `weekAtStart` is **still `null`**, the run has no floor to
 *   protect. `run.ended` clears `weekAtStart` and deliberately does not
 *   clear `week`, so the figure the reissue fell from can belong to a run
 *   that is over. Refusing to anchor here leaves a day lane with **no cap
 *   at all** — `weekCapFor` answers `null` — which is strictly more
 *   headroom than anchoring to the low figure gives it.
 *
 * So anchoring is the conservative direction, not the generous one, and
 * "the first accepted reading at or after `run.started`" stays one rule
 * with one meaning: a reissue is accepted, so it counts.
 */
export function weekRead(
  state: RunState,
  base: RunState,
  event: EventOf<'week.read' | 'week.reissued'>,
): RunState {
  const read = {
    percent: event.percent,
    from: event.from,
    readAt: event.at,
    /** Absent on every `week.read` written before M7-02, and `null` means the same. */
    resetAt: event.resetAt ?? null,
  }
  /**
   * **The first reading at or after `run.started` is the run's start, and
   * nothing after it is.** `startedAt` being set is what says the run has
   * begun; `weekAtStart` still being `null` is what says this is the first.
   * A reading taken while the run was only claimed is not the figure the run
   * began against, and a reading an hour later is not it either.
   */
  const atStart = state.startedAt !== null && state.weekAtStart === null ? read : state.weekAtStart
  return {
    ...base,
    week: read,
    weekAtStart: atStart,
    weekReads: [...state.weekReads, read],
  }
}

export function weekOverrideSet(
  _state: RunState,
  base: RunState,
  event: EventOf<'week.override_set'>,
): RunState {
  /** A bare override and a restore both clear the line; only an override with a `pct` sets one. */
  return { ...base, weekOverride: event.on, weekOverridePct: event.on ? (event.pct ?? null) : null }
}

/** Recorded so the day is flagged once, and nothing else moves. */
export function weekDayOver(state: RunState, base: RunState, event: EventOf<'week.day_over'>): RunState {
  return state.daysOver.includes(event.day)
    ? base
    : { ...base, daysOver: [...state.daysOver, event.day] }
}

/**
 * **The seat `RunState` had no room for.**
 *
 * `rate` used to be the seed and stay it, because fitting a sample needs
 * the sample before it and the running totals and neither was held. Both
 * are held now — `samples` is the run of pairs and `seedRate` is what the
 * fit falls back to — so the rate the run spends against is the measured
 * one from the second sample onward.
 *
 * The whole run of samples is refitted rather than updated in place. It is
 * a few hundred pairs a night, and `calibrateFrom` is the only place the
 * rule about a pair spanning a reset is written.
 */
export function calibrationSampled(
  state: RunState,
  base: RunState,
  event: EventOf<'calibration.sampled'>,
): RunState {
  const samples = [
    ...state.samples,
    {
      at: event.at,
      percentSpent: event.percentSpent,
      dollarsSpent: event.dollarsSpent,
      ...(event.resetAt === undefined ? {} : { resetAt: event.resetAt }),
    },
  ]
  const fit = calibrateFrom(samples, state.seedRate)
  return { ...base, samples, calibration: fit, rate: fit.dollarsPerPoint }
}

export function poolBudgetRead(
  state: RunState,
  base: RunState,
  event: EventOf<'pool.budget_read'>,
): RunState {
  return {
    ...base,
    poolReadings: {
      ...state.poolReadings,
      [event.pool]:
        event.reading.shape === 'window' ? { ...event.reading, readAt: event.at } : event.reading,
    },
  }
}

export function codexAccountRead(state: RunState, base: RunState, event: EventOf<'codex.account_read'>): RunState {
  const replacement = event.replaceLimits
  const lastKnownCodexPlan = event.account.planType ?? state.lastKnownCodexPlan ?? state.codexAccount?.planType
  const accountState = {
    ...base,
    codexAccount: event.account,
    ...(lastKnownCodexPlan == null ? {} : { lastKnownCodexPlan }),
  }
  if (replacement === undefined) return accountState
  const pools = new Set(replacement.pools)
  return {
    ...accountState,
    poolReadings: Object.fromEntries(Object.entries(state.poolReadings ?? {}).filter(([pool]) => !pools.has(pool))),
    ...(state.limited === undefined ? {} : {
      limited: state.limited.map((hold) => hold.until > event.at && hold.pool !== undefined && pools.has(hold.pool)
        ? { ...hold, until: replacement.until } : hold),
    }),
  }
}

export function usageRead(state: RunState, base: RunState, event: EventOf<'usage.read'>): RunState {
  if (state.install === null || state.install === undefined) return base
  if (!sameInstall(state.install, event.reading.install)) return base
  return { ...base, usage: [...(state.usage ?? []), event.reading] }
}

export function costMeasured(state: RunState, base: RunState, event: EventOf<'cost.measured'>): RunState {
  return { ...base, spend: withSpend(state.spend, event.task, event.spend) }
}

/** Kept once: the recap names the first tick the chat pane passed its share. */
export function deskSharePassed(state: RunState, base: RunState, event: EventOf<'desk.share_passed'>): RunState {
  if (state.deskShare !== null && state.deskShare !== undefined) return base
  return { ...base, deskShare: { share: event.share, limit: event.limit, at: event.at } }
}
