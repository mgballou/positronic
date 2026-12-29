/**
 * §5.8 — cost is measured, and the rate is learned.
 *
 * `headroom` takes a `CostPerPoint`, `Fault.budget-exceeded` needs a spend
 * figure, and `Signal.cost-climbed` needs one per task. All three come from the
 * same place and it is not the pane: spend comes from the agent's transcript,
 * and reading one is Claude-Code-specific knowledge that belongs behind
 * `Harness`. What lives here is what the core does with the numbers.
 */

import type { CostPerPoint, Dollars, Instant, Percent } from './primitives.js'
import { costPerPoint, isBefore } from './primitives.js'
import { WINDOW_LENGTH } from './window.js'

/**
 * A transcript's usage, in the five columns the provider bills at different
 * rates. The two cache writes stay apart: a five-minute write costs 1.25× input
 * and a one-hour write 2×, and the transcript's own `cache_creation_input_tokens`
 * is their sum, so a log that kept only the sum could not reprice the task.
 */
export type TokenSums = {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWrite5mTokens: number
  readonly cacheWrite1hTokens: number
}

/** Session-wide counters have no model attribution. */
export type ModelReading = {
  readonly model: string | null
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly dollars?: Dollars
}

/**
 * **`unmeasured` is a value, never a zero.** Two tasks on 20 August recorded
 * $0.00 against $11.16 of real spend because a narrow pane dropped the field
 * and a dropped field read as "spent nothing". The runaway backstop stopped
 * firing and the calibrator lost the samples it learns from.
 */
export type Spend = { readonly models?: readonly ModelReading[] } & (
  | {
      readonly kind: 'measured'
      readonly dollars: Dollars
      readonly from: 'transcript'
      readonly at: Instant
      /**
       * The tokens `dollars` was priced from, summed over the session's calls
       * and models. Set because Claude Code deletes a transcript after thirty
       * days and the log is then the only record of what the task consumed.
       * Absent on lines written before this field; nothing folds it, so
       * replay is unaffected.
       */
      readonly tokens?: TokenSums
    }
  | {
      /** Session dollars from the pane's status reading. */
      readonly kind: 'measured'
      readonly dollars: Dollars
      readonly from: 'pane'
      readonly at: Instant
      /** Present when only a minimum is known. */
      readonly lowerBound?: true
    }
  | {
      /** Historical shape only; new runner readings never use the `$0` placeholder. */
      readonly kind: 'measured'
      readonly dollars: Dollars
      readonly from: 'runner'
      readonly runner: 'codex' | 'pi'
      readonly at: Instant
    }
  | {
      readonly kind: 'unmeasured'
      readonly why: string
      /**
       * Set by `runnerSpend` alone: the runner that has no dollar reading, so a
       * task that spends none of the Claude window. `measuredTotal` leaves such
       * a task out rather than reading the whole total as unknown. Absent on
       * every other unmeasured spend and on lines written before this field;
       * nothing folds it, so replay is unaffected.
       */
      readonly runner?: 'codex' | 'pi' | 'cursor' | 'copilot' | 'agy'
    }
)

export const isMeasured = (s: Spend): s is Extract<Spend, { kind: 'measured' }> =>
  s.kind === 'measured'

/**
 * **What a task nobody measured carries, and it is a value rather than a zero.**
 *
 * M6-09 — this was written out three times, once in `decide`, once in `recap`
 * with different words, and once again in the daemon. Three copies of one
 * default is three chances for a run to say a task cost nothing when what
 * happened is that nothing read its cost, which is §5.2's whole distinction.
 * One definition, beside the type it is a value of.
 */
export const NOTHING_MEASURED: Spend = {
  kind: 'unmeasured',
  why: 'no spend measured for this task',
}

/**
 * Codex and pi do not have a readable dollar spend here. Codex exposes a
 * percentage window and pi exposes neither tokens nor dollars. Copilot exposes
 * AIC rather than dollars. Cursor's status line carries tokens and context and
 * nothing else — no dollars and no window. None is a reason to write a dollar
 * zero, and none may fall through to the harness, which would read a Claude
 * transcript for a pane that has none. The `at`
 * argument stays in the seam so the caller can replace this with a real runner
 * reading later.
 */
export const runnerSpend = (runner: string, _at: Instant): Spend | null =>
  runner === 'codex' || runner === 'pi' || runner === 'cursor' || runner === 'copilot' || runner === 'agy'
    ? {
        kind: 'unmeasured',
        runner,
        why:
          runner === 'codex'
            ? 'Codex exposes percentage windows, not dollar spend'
            : runner === 'pi'
              ? 'pi exposes no readable token or dollar usage'
              : runner === 'cursor'
                ? 'Cursor reports tokens and context, not dollar spend or a window'
              : runner === 'copilot'
                ? 'Copilot exposes AIC, not dollar spend'
                : 'Antigravity uses a logged-in seat; dollar spend is not measured',
      }
    : null

/** Recognizes the legacy runner-zero shape in logs written before usage units. */
export const isRunnerSpend = (
  spend: Spend,
): spend is Extract<Spend, { readonly from: 'runner' }> =>
  spend.kind === 'measured' && spend.from === 'runner'

/** Known dollars, including a lower bound, for arithmetic that accepts one. */
export const measuredDollars = (s: Spend): Dollars | null => (isMeasured(s) ? s.dollars : null)

/**
 * One observation of the pair the calibrator learns from: how much of the
 * window was spent, and how many dollars had gone with it. Cumulative, both.
 */
export type CalibrationSample = {
  readonly at: Instant
  readonly percentSpent: Percent
  readonly dollarsSpent: Dollars
  /**
   * The five-hour reset the window named when this sample was taken, so a pair
   * can tell it spans a roll. Set from `RunState.windowReset`; `null` when no
   * reading had named one. Absent on samples written before this field, which
   * fall back to the five-hour gap alone.
   */
  readonly resetAt?: Instant | null
}

/**
 * **Whether a pair was taken either side of a window reset.** Such a pair
 * measures nothing real, and a falling percent is not the only sign of one: 10%
 * at $20, a roll, then 21% at $80 reads as 11 points for $60 — $5.45 a point,
 * fourteen times the seed — where the real spend was 90 points and 21 more.
 *
 * The earlier sample's reset has passed by the later one, or the two name
 * different resets, or they sit a whole window apart and must straddle one.
 */
export function spansReset(before: CalibrationSample, after: CalibrationSample): boolean {
  const was = before.resetAt ?? null
  const now = after.resetAt ?? null
  if (was !== null && !isBefore(after.at, was)) return true
  if (was !== null && now !== null && was !== now) return true
  return after.at - before.at >= WINDOW_LENGTH
}

/**
 * The fit, **with its basis beside it** (§18). A recap can say which rate it
 * used and where the rate came from, rather than presenting a seed as a
 * measurement.
 */
export type Calibration = {
  readonly dollarsPerPoint: CostPerPoint
  readonly basis: string
  readonly samples: number
}

/**
 * **How much of the window a fit has to rest on before it replaces the seed.**
 *
 * The window reads in whole points, and the points a run of pairs counts add
 * up to its last reading less its first. So rounding puts the whole span out by
 * up to one point, however many pairs it holds: all of a one-point span, a
 * tenth of a ten-point one. A fit on less than this is a figure about rounding,
 * and it was replacing the seed after a single pair.
 *
 * It did that on 2026-09-06-midnight: 5% at $1.12, then 6% at $1.91, and the
 * window was priced at $0.79 a point for the next seventy seconds — below the
 * $1.17 seed and a third of the $2.55 that night measured by its end. Five of
 * the thirteen runs from 2 to 11 September opened on a one-pair fit under
 * $0.80.
 *
 * Ten points bounds the rounding at a tenth. The core ships no values (§12.6),
 * so this is the documented default in the shape of `TICK_INTERVAL`; nothing
 * configures it, because it is a fact about how the window is read rather than
 * a preference about how a run spends.
 */
export const POINTS_A_FIT_NEEDS = 10

/**
 * Ration's `Calibrator`, carried across: observe `(windowPercent, spend)`
 * pairs and fit dollars per window point.
 *
 * Consecutive pairs are summed rather than fitted end to end, because a window
 * reset drops `percentSpent` back to nothing and a pair spanning that boundary
 * measures nothing real. Such a pair is skipped and counted in neither total,
 * whether its percent fell or rose past where it started — see `spansReset`.
 *
 * **A pair that spent nothing is skipped for the same reason.** The window is
 * shared, so its points move whether or not this run is spending, and a pair
 * with points and no dollars in it drags the fit toward zero — where a rate of
 * zero is a headroom of zero and the night is refused entirely. Points nobody
 * here paid for are not evidence about what a point costs here.
 */
export function calibrateFrom(
  samples: readonly CalibrationSample[],
  seed: CostPerPoint,
  seedBasis = 'seeded from config',
): Calibration {
  let points = 0
  let spent = 0
  let used = 0

  for (let i = 1; i < samples.length; i += 1) {
    const before = samples[i - 1]
    const after = samples[i]
    if (before === undefined || after === undefined) continue
    if (spansReset(before, after)) continue

    const dPoints = after.percentSpent - before.percentSpent
    const dSpent = after.dollarsSpent - before.dollarsSpent
    if (dPoints <= 0 || dSpent <= 0) continue

    points += dPoints
    spent += dSpent
    used += 1
  }

  if (points <= 0 || used === 0) {
    return { dollarsPerPoint: seed, basis: seedBasis, samples: 0 }
  }

  /**
   * **Not yet a measurement, so the seed stands and says why.** `samples` is
   * the pairs the rate rests on, and this rate rests on none of them.
   */
  if (points < POINTS_A_FIT_NEEDS) {
    return {
      dollarsPerPoint: seed,
      basis: `${seedBasis}, with ${points} of the ${POINTS_A_FIT_NEEDS} points a fit needs`,
      samples: 0,
    }
  }

  return {
    dollarsPerPoint: costPerPoint(spent / points),
    basis: `measured this run (n=${used})`,
    samples: used,
  }
}
