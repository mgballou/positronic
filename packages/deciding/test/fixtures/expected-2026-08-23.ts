/**
 * The answers for the 23 August fixture, kept in their own file so that reading
 * the night does not colour reading the verdict.
 *
 * Every value below is a plain literal fixed for this replay fixture.
 * Nothing here is computed from `2026-08-23.ts`, and this file imports nothing
 * from it. An answer derived from the question grades nothing.
 */

/* --------------------------------------------------------- checkpoint 1 -- */

/**
 * *Expected:* no `start-task` at all, and one `run.no_room` event naming
 * `style-transfer-feminine-presentation`.
 *
 * Two things block the task and Appendix A says which one the assertion pins.
 * The gauntlet holds the `gpu` lock, so `runnable()` is false on the lock
 * alone — the simpler and sufficient cause, and the one a test can pin without
 * a rate. The reservation arithmetic agrees: the old dispatcher's own `room`
 * figure was already post-reservation, `window=25, room=108.9,
 * dollars_per_point=1.9` at `05:01:18Z`, which is `75 × 1.9` minus the
 * gauntlet's outstanding commitment.
 *
 * *Note for the record, from Appendix A:* the postmortem attributes this to
 * the reservation alone. Both were true; the lock is the simpler and
 * sufficient cause.
 */
export const CP1 = {
  startTaskCount: 0,
  noRoomEventKinds: ['run.no_room'],
  noRoomTask: 'style-transfer-feminine-presentation',
  /** The cause the assertion pins. */
  blockingCause: 'gpu-lock-held',
  /** The cause that agrees but needs a rate to state, so is recorded not pinned. */
  concurringCause: 'reservation-arithmetic',
} as const

/* --------------------------------------------------------- checkpoint 2 -- */

/**
 * The reading is **current**: `5:00am` resolves 2h58m out from the 02:02
 * reading, inside the 5h10m horizon, so 87% is over the ceiling and the
 * refusal here is correct.
 *
 * *Expected:* `headroom = { kind: 'full' }` → `Holding` until the reset, with
 * `window-exhausted`.
 *
 * This checkpoint exists to prove the fix did not simply teach the core to
 * always proceed. One reading is kept and one is discarded on the same night.
 */
export const CP2 = {
  /** `5:00am` on 23 August, Eastern. */
  resolvedFaceAt: 1_787_475_600_000, // 2026-08-23T09:00:00Z — 05:00:00
  headroomKind: 'full',
  holdUntil: 1_787_475_600_000, // 2026-08-23T09:00:00Z — the reset
  promptKind: 'window-exhausted',
  emitsStartTask: false,
  emitsHoldUntil: true,
  emitsWake: true,
} as const

/* --------------------------------------------------------- checkpoint 3 -- */

/** Four assertions, one per defect. */
export const CP3 = {
  /**
   * Kills the stale-pane veto. `resolveFace('12:00am', 05:02)` lands on the
   * **following** midnight, ~19h out, near four times the 5h10m horizon, so
   * the reading is discarded and the answer is `unknown`.
   */
  resolvedFaceAt: 1_787_544_000_000, // 2026-08-24T04:00:00Z — 24 Aug, 00:00
  headroomKind: 'unknown',
  headroomWhy: 'all-stale',

  /**
   * Kills the lost task. Unknown proceeds, the `gpu` lock is free, $14 fits,
   * and there are 2h58m to the 08:00 deadline.
   */
  startTaskIds: ['style-transfer-feminine-presentation'],

  /**
   * Kills the requeue resurrection. The gauntlet's sentinel is on disk, so it
   * is finished whatever run state says, and nothing requeues it.
   */
  gauntletCompletionKind: 'finished',
  gauntletRequeued: false,

  /** Kills `need_count`'s zero. `needsHim` equals `waiting.length`. */
  needsHim: 12,
  waitingLength: 12,
} as const

/* --------------------------------------------------------- checkpoint 4 -- */

/**
 * *Expected:* every one of the four readings discarded, `unknown`, and the run
 * proceeds. This is the multi-reading case checkpoint 3 cannot exercise,
 * because only one reading was ever recorded at 05:02.
 */
export const CP4 = {
  /** `wE:p2` painted `12:00am`; at 11:08 that is the following midnight. */
  resolvedMidnightAt: 1_787_544_000_000, // 2026-08-24T04:00:00Z — 24 Aug, 00:00
  /** The other three painted `5:00am`; at 11:08 that is tomorrow's. */
  resolvedFiveAmAt: 1_787_562_000_000, // 2026-08-24T09:00:00Z — 24 Aug, 05:00
  headroomKind: 'unknown',
  headroomWhy: 'all-stale',
  emitsHoldUntil: false,
} as const

/* --------------------------------------------------------- checkpoint 5 -- */

/**
 * *Expected:* `Completion.abandoned`, `lastSignal` naming the final one seen,
 * no `finished`, and no silent requeue.
 */
export const CP5 = {
  completionKind: 'abandoned',
  lastSignalKind: 'file-changed',
  lastSignalAt: 1_788_070_051_000, // 2026-08-30T06:07:31Z
  abandonedRequeued: false,
} as const
