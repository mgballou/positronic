/**
 * The seam between the frozen 23 August fixture and a core that is being built
 * underneath it.
 *
 * **This is the one file in the fixture that is expected to change.** The
 * fixture (`2026-08-23.ts`), the answers (`expected-2026-08-23.ts`) and the
 * test (`../fixture-23-august.test.ts`) are frozen at M1-02 and are not edited
 * again. Each later M1 implementation item rewires exactly one signature below
 * to the real function in `../../src/`, deletes the stub, and the same frozen
 * test turns from red to green one assertion at a time.
 *
 * Nothing here is an implementation and nothing here may become one. What is
 * left unwired is `decide` and `recapDataFor`, and both still throw
 * `NotImplemented`.
 *
 * Two places where §5 does not write what Appendix A grades, both marked below:
 * `decide`'s return shape, and the producer of `RecapData`.
 */

import type { LockHold } from '../../src/commitment.js'
import { decide as decideFor } from '../../src/decide.js'
import { EMPTY_RUN_STATE } from '../../src/event.js'
import { mins } from '../../src/primitives.js'
import type { Command, EventDraft, RunState } from '../../src/event.js'
import type { RecapData } from '../../src/recap.js'
import { recapDataFor as recapDataForRun } from '../../src/recap.js'
import { WINDOW_CEILING_PCT } from '../../src/headroom.js'
import { lockId } from '../../src/primitives.js'
import type { Instant } from '../../src/primitives.js'
import type { Task } from '../../src/queue.js'
import type { FixtureRunState, FixtureRunning, FixtureTask } from './2026-08-23.js'

/* --------------------------------------------------------------- §5.1 -- */

/** Rewired at M1-03. The local declaration is gone; this is the real union. */
export type { WindowReading } from '../../src/window.js'

/** Rewired at M1-04. */
export type { Headroom } from '../../src/headroom.js'

/* --------------------------------------------------------------- §5.2 -- */

/** Rewired at M1-07. */
export type {
  AbandonReason,
  Completion,
  HeldReason,
  SentinelIndex,
  SentinelRecord,
  Signal,
} from '../../src/completion.js'

/* --------------------------------------------------------------- §5.3 -- */

/** Rewired at M1-10. */
export { PROMPT_KINDS } from '../../src/prompt.js'
export type { PromptKind } from '../../src/prompt.js'

/**
 * Rewired at M1-11. §5.3's `Command` is written out in `src/event.ts`, because
 * §6.2's `recovery.accepted` carries the commands she returned and the `Event`
 * union cannot be written without them. `HoldReason` and `RecapKind` come with
 * it; §5.3 leaves details of each open.
 */
export type { Command, HoldReason, RecapKind } from '../../src/event.js'

/* --------------------------------------------------------------- §5.4 -- */

/**
 * §5.4 lists `TaskReport`, `Defect`, `Seed` and `CarriedItem` by name only, and
 * nothing in `src/` declares one yet. They land with `recapDataFor` at M1-15.
 */
/** Rewired at M1-15. */
export type { CarriedItem, Defect, RecapData, Seed, TaskReport } from '../../src/recap.js'

/* --------------------------------------------------------------- §5.5 -- */

/** Rewired at M1-08. */
export type { Task } from '../../src/queue.js'

/**
 * Rewired at M1-11. §5.9 names `RunningTask` and `RunState` writes the shape
 * inline, so this reads it off the real projection rather than restating it.
 */
export type RunningTask = RunState['running'][number]
export type TaskSignals = RunState['signals'][number]

/* ------------------------------------------------------- run state -- */

/** Rewired at M1-11. The real projection over the log. */
export type { RunState } from '../../src/event.js'

/** Appendix A's `gpu` is a lock name; `LockId` is the branded form of one. */
function asTask(t: FixtureTask): Task {
  return {
    id: t.id,
    budget: t.budget,
    minutes: t.minutes,
    lock: t.lock === null ? null : lockId(t.lock),
    brief: 'queue/briefs/x.md',
  }
}

/**
 * Appendix A checkpoint 1 turns on the `gpu` lock — the gauntlet is running and
 * holds it, and that is the deterministic cause the checkpoint pins. So this is
 * the one default below that is not empty: a running task with a lock holds it.
 */
function locksHeldBy(running: readonly FixtureRunning[]): readonly LockHold[] {
  return running.flatMap((r) =>
    r.task.lock === null ? [] : [{ lock: lockId(r.task.lock), by: r.task.id }],
  )
}

/**
 * The fixture was frozen before the projection existed and records less than it
 * holds. This fills the gap here rather than in `src/`, because it is an
 * artefact of the ordering and not a shape the core owes anyone.
 */
export function asRunState(fixture: FixtureRunState): RunState {
  return {
    ...EMPTY_RUN_STATE({
      zone: fixture.zone,
      rate: fixture.rate,
      /**
       * The fixture records no ceiling and §5.1's signature had nowhere to put
       * one. 85 is the figure that makes checkpoint 1's 42% under it and
       * checkpoint 2's 87% over it, which is what Appendix A grades each as.
       */
      ceiling: WINDOW_CEILING_PCT,
      deadline: fixture.deadline,
      concurrency: fixture.concurrency,
      idleSpan: fixture.idleSpan,
      refill: false,
      recapWait: mins(10),
    }),

    /**
     * Appendix A's checkpoint 2 expects `decide` to **produce** the hold, so a
     * checkpoint already in `holding` would grade nothing. Every checkpoint is
     * a run mid-dispatch, which is also the phase the night was in at each of
     * the five instants.
     */
    phase: 'dispatching',

    queue: fixture.queue.map(asTask),
    started: fixture.started,
    running: fixture.running.map((r) => ({
      task: asTask(r.task),
      pane: r.pane,
      since: r.since,
    })),
    sentinels: fixture.sentinels,
    signals: fixture.signals,
    readings: fixture.readings,
    openDecisions: fixture.openDecisions,
    locks: locksHeldBy(fixture.running),

    /**
     * Everything `EMPTY_RUN_STATE` leaves empty stays empty, because the
     * fixture records nothing about it and empty is the honest reading:
     *
     * - `runId`, `lane` — Appendix A names the queue file, never a run id.
     * - `spend` — no cost figure appears at any checkpoint, so every running
     *   task reserves its whole budget. §5.9's conservative direction.
     * - `world` — no precondition appears in the eight-row queue table.
     * - `holdUntil` — checkpoint 2 grades the hold `decide` produces, not one
     *   already taken.
     * - `fault` — no checkpoint is in `Degraded`.
     * - `recent` — Appendix A grades decisions and none of them reads the tail.
     * - `droppedTail` — the fixture is data, never a replayed log (Appendix A's
     *   first paragraph).
     * - `abandoned` — checkpoint 5 grades `completionOf` deriving that verdict,
     *   so recording it here would grade nothing.
     */
  }
}

/**
 * §5.9: *"`decide` emits `run.no_room` with the task, the headroom, the
 * commitment and the shortfall, every time."* `run.no_room` is not a member of
 * §5.3's `Command`, so §4's `decide(state, now) → Command[]` cannot carry it.
 * The seam records both until the spec settles which one moves.
 *
 * Rewired at M1-12. The shape the seam declared is now the real draft, read
 * off `Event` rather than restated: an event without its id, because `decide`
 * is pure and cannot mint one.
 */
export type DecisionEvent = Extract<EventDraft, { readonly kind: 'run.no_room' }>

/**
 * `Decided.events` carries only the decisions that produce no command, and
 * today that is `run.no_room` alone. A draft of any other kind is reported as
 * itself rather than filtered away, so checkpoint 1 still grades the whole
 * event list and a stray draft fails it by name.
 */
type SeenDraft = DecisionEvent | { readonly kind: EventDraft['kind']; readonly task: undefined }

export type DecideOutcome = {
  readonly commands: readonly Command[]
  readonly events: readonly SeenDraft[]
}

const seen = (e: EventDraft): SeenDraft =>
  e.kind === 'run.no_room' ? e : { kind: e.kind, task: undefined }

/* ----------------------------------------------------------- the four -- */

/** §5.1 — rewired at M1-03. */
export { resolveFace } from '../../src/window.js'

/** §5.1 — rewired at M1-04. */
export { headroom } from '../../src/headroom.js'

/** §5.2 — rewired at M1-07. */
export { completionOf } from '../../src/completion.js'

/**
 * §4 — rewired at M1-12, which owns `Idle`, `Armed` and `Dispatching`. The
 * other eight phases return nothing until M1-13 and M1-14 fill them, and every
 * checkpoint here is a run mid-dispatch.
 */
export function decide(state: FixtureRunState, now: Instant): DecideOutcome {
  const decided = decideFor(asRunState(state), now)
  return { commands: decided.commands, events: decided.events.map(seen) }
}

/**
 * Not one of the four. §5.4 writes `RecapData` as a type and neither §5 nor
 * §11 names the function that builds one, yet Appendix A's checkpoint 3 grades
 * `RecapData.counts.needsHim`. The gap is in the spec, and M1-15 filled it.
 * Rewired at M1-15; `now` is kept
 * because the frozen test passes it, and the real builder does not need one.
 */
export function recapDataFor(state: FixtureRunState, _now: Instant): RecapData {
  return recapDataForRun(asRunState(state))
}
