/**
 * Every event kind and the handler that folds it, in one table.
 *
 * `Folds` makes the table exhaustive: a new member of `Event` with no entry
 * here, or an entry for a kind that no longer exists, fails to compile. A kind
 * that projects nothing maps to `unchanged`, and the comment beside it says
 * why, because a fold that drops an event is a decision and not an oversight.
 *
 * This module imports only the handler modules, so building the table at
 * module scope reads no binding from the `event.ts` cycle.
 */

import { faultCleared, faultEscalated, faultRaised, faultRetried } from './fault.js'
import { recoveryAccepted, recoveryRejected, recoveryStuck } from './fault.js'
import type { Folds } from './fold.js'
import { unchanged } from './fold.js'
import {
  decisionClosed,
  decisionOpened,
  promptPutting,
  promptSent,
  promptUndelivered,
  recapFailed,
  recapPublished,
  recapPublishing,
} from './prompt.js'
import {
  queueEditIgnored,
  queueEdited,
  queueFileRead,
  queueFileRefused,
  queueLoaded,
  queueRowRefused,
} from './queue.js'
import {
  calibrationSampled,
  codexAccountRead,
  costMeasured,
  deskSharePassed,
  poolBudgetRead,
  usageRead,
  weekDayOver,
  weekOverrideSet,
  weekRead,
  windowRead,
} from './readings.js'
import {
  machineSlept,
  phaseEntered,
  runClaimed,
  runEnded,
  runGrounded,
  runHeld,
  runOverran,
  runStarted,
  runStopped,
  runUngrounded,
  runUntilSet,
  workspaceSettled,
} from './run.js'
import { runNoRoom } from './no-room.js'
import { runNothingFits, runnerFell, runnerProbed, runnerSkipped, runnerWaited, runnerWaitsObserved } from './runner.js'
import {
  blockHeld,
  paneResumedAfterLimit,
  sentinelSeen,
  signalSeen,
  taskAbandoned,
  taskAdopted,
  taskHeld,
  taskLimitLifted,
  taskLimitRequeued,
  taskLimited,
  taskNudged,
  taskBackgroundSeen,
  taskStarted,
  taskStartFailed,
  taskUnheld,
} from './task.js'
import { agentResolved, commitUnsigned, lockElsewhere, lockReleased, lockTaken, routingResolved, sourceEmitted } from './world.js'

export const FOLDS: Folds = {
  'run.claimed': runClaimed,
  'run.started': runStarted,
  'run.overran': runOverran,
  'run.stopped': runStopped,
  'run.grounded': runGrounded,
  'run.ungrounded': runUngrounded,
  'run.until_set': runUntilSet,
  'run.ended': runEnded,
  'phase.entered': phaseEntered,
  'run.held': runHeld,

  'queue.loaded': queueLoaded,
  'queue.rowRefused': queueRowRefused,
  'queue.fileRefused': queueFileRefused,
  'queue.fileRead': queueFileRead,
  'queue.editIgnored': queueEditIgnored,
  'queue.edited': queueEdited,

  'task.started': taskStarted,
  'task.starting': unchanged,
  'task.start_pane': unchanged,
  'task.start_attempt_failed': unchanged,
  'task.start_failed': taskStartFailed,
  'task.adopted': taskAdopted,
  'task.pane_wait': unchanged,
  'task.nudged': taskNudged,
  'task.background_seen': taskBackgroundSeen,
  'task.limited': taskLimited,
  'task.limit_requeued': taskLimitRequeued,
  'task.limit_lifted': taskLimitLifted,
  'task.abandoned': taskAbandoned,
  /** Supervision records are durable evidence; the source log remains canonical. */
  'progress.seen': unchanged,
  'stall.seen': unchanged,
  'task.wrap_up_asked': (state, base, event) => ({
    ...base,
    running: state.running.map((row) => row.task.id === event.task ? { ...row, wrapUpAsked: true } : row),
  }),
  'task.supervision_resumed': unchanged,
  'task.status_asked': unchanged,
  'task.status_answered': unchanged,
  'task.approach_asked': unchanged,
  'task.stepped_up': unchanged,
  'task.stuck': unchanged,
  /** Nothing started, so nothing moved. The record is the whole point. */
  'task.skipped': unchanged,
  'task.held': taskHeld,
  'task.unheld': taskUnheld,

  'runner.skipped': runnerSkipped,
  'runner.waited': runnerWaited,
  'runner.waits_observed': runnerWaitsObserved,
  'runner.fell': runnerFell,
  'run.no_room': runNoRoom,
  'runner.probed': runnerProbed,
  'run.nothing_fits': runNothingFits,

  'sentinel.seen': sentinelSeen,
  'signal.seen': signalSeen,

  'window.read': windowRead,
  'week.read': weekRead,
  'week.reissued': weekRead,
  /** A record that a reading was refused. The run's figure does not move. */
  'week.read_rejected': unchanged,
  /**
   * **Folded to nothing, on purpose.** The day index counts from the
   * configured cadence and keeps counting from it; this is the record that an
   * instrument said otherwise, so a person can go and look. Nothing decides
   * on it, and a log written before it replays to the same state.
   */
  'week.reset_moved': unchanged,
  'week.override_set': weekOverrideSet,
  /** The record that an arming reached no night. Nothing decides on it. */
  'week.override_expired': unchanged,
  'week.day_over': weekDayOver,

  /** Chat availability is observed at delivery time. */
  'chat.recovery': unchanged,
  'prompt.undelivered': promptUndelivered,
  /** The interruption is evidence only; it carries no state to project. */
  'prompt.draft_unrestored': unchanged,

  'machine.slept': machineSlept,
  'workspace.settled': workspaceSettled,
  /** Nothing to project. The pane is gone; `RunState` never held one. */
  'agent.retired': unchanged,
  /** Nothing to project. The next `resolve` finds the session by its name. */
  'agent.started': unchanged,
  /** Nothing to project. The sweep reads its own lines back from the log. */
  'workspace.closed': unchanged,
  'workspace.kept': unchanged,
  'agent.resolved': agentResolved,
  'routing.resolved': routingResolved,
  'window.stale_ignored': unchanged,
  'cost.measured': costMeasured,
  'usage.read': usageRead,

  /**
   * Nothing to project. The task is running and stays running — the whole
   * point of the line is that the block changed nothing, and a `RunState`
   * that carried it would be carrying a non-event.
   */
  'block.ignored': unchanged,
  'block.held': blockHeld,
  'pane.resumed_after_limit': paneResumedAfterLimit,
  /** The record of a key sent or a pane stopped; the abandon or prompt after it moves the state. */
  'pane.screen_acted': unchanged,

  'lock.taken': lockTaken,
  'lock.released': lockReleased,
  'lock.elsewhere': lockElsewhere,

  'source.emitted': sourceEmitted,
  'source.failed': unchanged,
  'source.recovered': unchanged,
  /** Disk availability is operational evidence, not projected run state. */
  'disk.full': unchanged,
  'disk.recovered': unchanged,
  'commit.unsigned': commitUnsigned,

  'fault.raised': faultRaised,
  'daemon.fault_observed': unchanged,
  'daemon.fault_recovered': unchanged,
  'fault.retried': faultRetried,
  'fault.cleared': faultCleared,
  'fault.escalated': faultEscalated,
  'recovery.accepted': recoveryAccepted,
  'recovery.rejected': recoveryRejected,
  'recovery.stuck': recoveryStuck,

  'control.received': unchanged,
  'control.rejected': unchanged,
  'control.foreign': unchanged,
  'control.coerced': unchanged,
  'decision.shadowed': unchanged,

  'prompt.putting': promptPutting,
  'prompt.sent': promptSent,
  'recap.publishing': recapPublishing,
  'recap.failed': recapFailed,
  'recap.published': recapPublished,
  'recap.undelivered': unchanged,
  'decision.opened': decisionOpened,
  'decision.closed': decisionClosed,

  /**
   * A record of the fit, and nothing else. The rate moves on
   * `calibration.sampled`; folding it twice is how the log and the
   * arithmetic would come to disagree.
   */
  'calibration.fitted': unchanged,
  'calibration.sampled': calibrationSampled,
  'pool.budget_read': poolBudgetRead,
  'codex.account_read': codexAccountRead,
  /** Folded to nothing: a pool with no instrument has no reading to keep. */
  'pool.unread': unchanged,
  'desk.share_passed': deskSharePassed,
  /** Config is external to run state; preserve the audit record without changing this run. */
  'pool.cap_changed': unchanged,
}
