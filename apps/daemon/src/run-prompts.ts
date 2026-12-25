import { join } from 'node:path'

import {
  RESEND_CAP, agentName, finishedLine, instant, missingLine, purposeSlot, queueView, recapFactsFor, ruleId,
} from '../../../packages/deciding/src/index.js'
import type { Instant, PromptKind, RunState, WakeKind } from '../../../packages/deciding/src/index.js'
import { governsFacts } from '../../../packages/deciding/src/governs.js'
import { LANE_WAKE_KINDS } from '../../../packages/deciding/src/lane-wake.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { fragmentsFor, promptFor, render } from '../../../packages/deciding/src/prompt.js'
import type { PromptSlots, RenderedPrompt } from '../../../packages/deciding/src/prompt.js'
import { wakeReminders } from '../../../packages/runtime/src/reminders.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

/** The slot a figure the daemon does not read yet fills. It names itself, so the pane never reads a blank as a zero. */
const NOT_MEASURED = 'not measured by the daemon'

/** What the run-pane prompts need from the instance, besides the run's own state. */
export type RunPromptContext = {
  /** The instance folder: the lane's queue lives under it. */
  readonly folder: string
  readonly lane: string
  /** The watched control folder, where an answer lands. */
  readonly controlDir: string
  /** Where the daemon writes this run's recap (`<state>/recaps/<run>.json`). */
  readonly recapPath: string
  /** The config's opening text for prompts to the run pane. */
  readonly preamble?: string | undefined
  /** The instance's skill for each prompt kind, which the prompt names in its last line. */
  readonly skills?: Readonly<Record<string, string>> | undefined
  /** The instance's named blocks (`prompts.fragments`); `fragmentsFor` picks a kind's. */
  readonly fragments?: Readonly<Record<string, string>> | undefined
  /** The runner's bounds, which the lane wake carries: it is the prompt a run's work starts with. */
  readonly role?: string | undefined
  /** The reminders due as a lane wake is sent (`wakeReminders`); empty or absent is none. */
  readonly reminders?: string | undefined
}

/**
 * A rendered prompt as one text, in the order the old engine's herdr adapter sent it: the
 * standing rule, the situational blocks, what this is about, the work, then what to do when it
 * is done. Sending `body` alone left out the subject and the line naming the skill.
 */
/** The blocks of the instance's `prompts.fragments` that `fragmentsFor` picks for a run-pane prompt of `kind`. */
export function runPaneFragments(kind: PromptKind, fragments: Readonly<Record<string, string>> | undefined): readonly string[] {
  return fragmentsFor({ preamble: '', skills: {}, fragments: { ...fragments } }, kind).texts
}

export function promptText(rendered: RenderedPrompt): string {
  return [rendered.preamble, ...rendered.fragments, rendered.subject, rendered.body, rendered.directive]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join('\n\n')
}

const iso = (at: number | null | undefined): string => at === null || at === undefined ? NOT_MEASURED : new Date(at).toISOString()
const untilSlot = (state: RunState): string => state.deadline === null ? 'none (this lane has no cutoff)' : iso(state.deadline)
const pendingRows = (state: RunState) => queueView(state)
  .filter((entry) => entry.kind === 'pending' && !state.started.includes(entry.task.id)).map((entry) => entry.task)
const dollars = (value: number): string => `$${value.toFixed(2)}`
const latestReading = (state: RunState) => state.readings.findLast((reading) => reading.kind === 'reading')

/**
 * Each waiting row's last written refusal, in queue order. `run.no_room` is
 * written when a row's reason changes, so a row refused for the same reason all
 * night has one line, long past the fifty events in `recent`: the state keeps
 * it, and `at` is when the reason began.
 */
function lastRefusals(state: RunState) {
  const rows = pendingRows(state)
  return rows.flatMap((task) => {
    const refusal = (state.noRoom ?? []).find((row) => row.task === task.id)
    return refusal === undefined ? [] : [{ task, why: refusal.why, shortfall: refusal.shortfall, at: refusal.at }]
  })
}

/**
 * What the standstill has, and the row closest to fitting. Both come from
 * `run.nothing_fits`, which each new standstill writes with that tick's figures;
 * a refusal's `shortfall` is from the tick its reason began. A state with no
 * standstill in it falls back to the refusals.
 */
function standstillSlots(standing: RunState['nothingFits'], refusals: ReturnType<typeof lastRefusals>) {
  if (standing?.by === 'the-deadline') {
    const minutes = (ms: number): string => `${String(Math.floor(ms / 60_000))} minutes`
    return {
      room: `${minutes(standing.left)} left before its deadline`,
      task: String(standing.shortest.task),
      ask: `${minutes(standing.shortest.needs)} (past-the-deadline)`,
    }
  }
  if (standing !== null) {
    return {
      room: `${dollars(Number(standing.headroom))} of room`,
      task: String(standing.cheapest.task),
      ask: `${dollars(Number(standing.cheapest.ask))} (no-room)`,
    }
  }
  const closest = refusals.filter((row) => row.shortfall > 0).sort((a, b) => a.shortfall - b.shortfall)[0] ?? refusals[0]
  if (closest === undefined) return { room: 'no room it measured', task: 'no row', ask: 'nothing' }
  return {
    room: `${dollars(Math.max(0, Number(closest.task.budget) - closest.shortfall))} of room`,
    task: String(closest.task.id),
    ask: `${dollars(Number(closest.task.budget))} (${closest.why})`,
  }
}

/** Rows that started, are not running, and wrote no sentinel and were not abandoned: what the limit took. */
function lostRows(state: RunState): readonly string[] {
  const running = new Set(state.running.map((item) => item.task.id))
  const settled = new Set([...state.sentinels.map((s) => s.task), ...state.abandoned.map((a) => a.task),
    ...queueView(state).flatMap((q) => q.kind === 'resolved' ? [q.task.id] : [])])
  return state.started.filter((task) => !running.has(task) && !settled.has(task)).map(String)
}

const answerSlots = (kind: PromptKind, context: RunPromptContext) => ({
  answerPath: join(context.controlDir, `${kind}.json`),
  // The answer names the ask by its kind, as `queue-empty`'s does.
  promptId: kind,
})

const laneWakeSlots = (kind: WakeKind, state: RunState, context: RunPromptContext, now: Instant, runId: string): PromptSlots => ({
  now: iso(now),
  lane: context.lane,
  runId,
  queuePath: join(context.folder, 'queue', context.lane),
  pending: String(pendingRows(state).length),
  purpose: purposeSlot(kind, undefined),
  until: untilSlot(state),
  governs: governsFacts(state, now),
  reminders: context.reminders ?? '',
})

/**
 * Every slot of `kind`, each from the run, the config, or a sentence that says the daemon does
 * not measure it. `null` for a kind this module does not build: `queue-empty` and
 * `recover-unknown-state` have their own builders, and the rest are a fault's or a task's.
 */
export function runPromptSlots(kind: PromptKind, state: RunState, context: RunPromptContext, now: Instant): PromptSlots | null {
  const runId = String(state.runId ?? '')
  switch (kind) {
    case 'midnight-wake':
    case 'noon-wake':
    case 'lane-wake':
      return laneWakeSlots(kind, state, context, now, runId)
    case 'feed-queue': {
      const pending = pendingRows(state)
      const refused = new Set(lastRefusals(state).map((row) => row.task.id))
      return {
        runId, windowLeft: NOT_MEASURED, until: untilSlot(state), pending: String(pending.length),
        runnable: String(pending.filter((task) => !refused.has(task.id)).length), governs: governsFacts(state, now),
      }
    }
    case 'nothing-fits': {
      const refusals = lastRefusals(state)
      return {
        runId,
        ...standstillSlots(state.nothingFits, refusals),
        outlook: 'The daemon does not forecast when the room comes back.',
        refused: refusals.map((row) => `- ${String(row.task.id)}: ${row.why}, asks ${dollars(Number(row.task.budget))}`).join('\n') || '- none recorded',
        until: untilSlot(state),
      }
    }
    case 'window-exhausted': {
      const reading = latestReading(state)
      return {
        percent: reading?.kind === 'reading' ? `${String(reading.percent)} percent` : NOT_MEASURED,
        ceiling: NOT_MEASURED, runId, resetAt: iso(reading?.kind === 'reading' ? reading.resetAt : null),
        afterReset: '', until: untilSlot(state), governs: governsFacts(state, now),
      }
    }
    case 'resume-after-limit': {
      const reading = latestReading(state)
      return {
        runId, resetAt: iso(reading?.kind === 'reading' ? reading.resetAt : null),
        outstanding: lostRows(state).map((task) => `- ${task}: started, and its pane is gone with no sentinel`).join('\n') || '- none',
        ...answerSlots(kind, context),
      }
    }
    case 'precondition-expired': {
      const waiting = lastRefusals(state).find((row) => row.why === 'precondition-unmet')
      const since = waiting?.at
      return {
        task: waiting === undefined ? 'a waiting row' : String(waiting.task.id),
        precondition: waiting === undefined ? NOT_MEASURED : JSON.stringify(waiting.task.preconditions ?? []),
        since: iso(since), now: iso(now), writer: 'The daemon does not know what was meant to satisfy it.',
        windowLeft: NOT_MEASURED, runId, ...answerSlots(kind, context),
      }
    }
    case 'instruction-uncaptured':
      return { transcriptPath: join(context.folder, 'var', 'transcripts', `${runId}.jsonl`) }
    case 'queue-refused':
      if (!state.pendingLoadRefusals?.length) return null
      return { runId, rows: state.pendingLoadRefusals.map(({ row, why }) => `${row}: ${why}`).join('\n') }
    case 'build-recap': {
      const facts = recapFactsFor(state)
      return {
        recap: state.title, localPath: context.recapPath, finished: finishedLine(facts), missing: missingLine(facts),
        answerPath: answerSlots(kind, context).answerPath, runId,
      }
    }
    case 'orphan-adopted': {
      const adopted = state.recent.findLast((event) => event.kind === 'task.adopted')
      return {
        agent: adopted?.kind === 'task.adopted' ? String(adopted.task) : NOT_MEASURED,
        pane: adopted?.kind === 'task.adopted' ? String(adopted.pane) : NOT_MEASURED,
        runId, ...answerSlots(kind, context),
      }
    }
    default:
      return null
  }
}

/**
 * Put `kind` again? Once it landed, the run waits on the answer; until then it is tried up to
 * `RESEND_CAP` times, as `askAgain` in `decide.ts` offers. `build-recap` is exempt: the decider
 * bounds it by `recapWait` and asks only while no send of it has landed.
 */
export function mayPut(state: RunState, kind: PromptKind): boolean {
  if (kind === 'build-recap') return true
  const open = state.asked[kind]
  return open === undefined || (open.landed === 0 && open.asks < RESEND_CAP)
}

export type RunPromptDependencies = {
  readonly log: EventLog
  /** The run state a replay starts from. */
  readonly seed: RunState
  readonly clock: () => number
  /** The instance's name. */
  readonly name: string
  readonly context: RunPromptContext
  /** Put the text to the run pane and name who received it. A throw is logged `prompt.undelivered`. */
  readonly send: (kind: PromptKind, text: string) => Promise<string>
}

const FROM_THE_DAEMON = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const

/**
 * Render `kind` from the run, put it to the run pane, and log `prompt.sent` or
 * `prompt.undelivered` (the decision asked for nine kinds and the
 * daemon sent one). Returns false for a kind it does not build. A send it may not repeat
 * (`mayPut`) does nothing.
 */
export function runPromptWake(deps: RunPromptDependencies): (kind: PromptKind) => Promise<boolean> {
  return async (kind) => {
    const state = await deps.log.replay(deps.seed)
    const now = instant(deps.clock())
    const wakes = (LANE_WAKE_KINDS as readonly PromptKind[]).includes(kind)
    const reminders = wakes && mayPut(state, kind) ? await wakeReminders(deps.context.folder, deps.seed.zone, now) : ''
    const slots = runPromptSlots(kind, state, { ...deps.context, reminders }, now)
    if (slots === null) return false
    if (!mayPut(state, kind)) return true
    const role = wakes && deps.context.role !== undefined ? [deps.context.role] : []
    const text = promptText(render(promptFor(kind), slots, deps.context.preamble ?? '', deps.context.skills?.[kind] ?? null, [...role, ...runPaneFragments(kind, deps.context.fragments)]))
    let target = namesFor(deps.name).runPane
    try {
      target = await deps.send(kind, text)
      await deps.log.append({
        at: instant(deps.clock()), kind: 'prompt.sent', prompt: kind, to: agentName(target), slots,
        origin: FROM_THE_DAEMON, causedBy: state.recent.at(-1)?.id ?? null,
      })
    } catch (error) {
      await deps.log.append({
        at: instant(deps.clock()), kind: 'prompt.undelivered', prompt: kind, to: agentName(target),
        why: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }
}
