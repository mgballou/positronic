import { join } from 'node:path'

import { agentName, helperName, helperSlugFor, instant, missingLine, queueView, ruleId } from '../../../packages/deciding/src/index.js'
import type { RecapFacts, RunState } from '../../../packages/deciding/src/index.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { idlePoolRefill, runnerRefill } from '../../../packages/deciding/src/roles.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'
import type { PromptSlots } from '../../../packages/deciding/src/prompt.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { promptText, runPaneFragments } from './run-prompts.js'

/** The slot a figure the daemon does not read yet fills. It names itself, so the desk never reads a blank as a zero. */
const NOT_MEASURED = 'not measured by the daemon'

/** What `finding` says when no row is held: the queue is spent or its rows wait on each other. */
export const PLAIN_FINDING = 'The queue holds nothing that can still be started.'

/**
 * The answer to `queue-empty` is a queue edit, and the fold voids the ask on one. The recovery
 * fold ties an answer to its ask by this literal id, so the prompt hands it over as `{promptId}`.
 */
const PROMPT_ID = 'queue-empty'

export type QueueEmptyContext = {
  /** The instance folder: the lane's queue lives under it. */
  readonly folder: string
  readonly lane: string
  /** The watched control folder, where the answer lands. */
  readonly controlDir: string
}

/**
 * The rows still waiting that the daemon is holding, in queue order, with the hold's reason.
 * A hold on a row that has since started or gone is not a held row.
 */
function heldWaiting(state: RunState): readonly { readonly task: RunState['queue'][number]['id']; readonly why: string }[] {
  const waiting = new Set(queueView(state)
    .filter((entry) => entry.kind === 'pending' && !state.started.includes(entry.task.id))
    .map((entry) => entry.task.id))
  return (state.heldRows ?? []).filter((held) => waiting.has(held.task)).map((held) => ({ task: held.task, why: held.why }))
}

/**
 * `{finding}`: the recap's own account of held rows (`missingLine`), so the desk reads each row's
 * reason in the words the morning recap uses; the plain sentence when nothing is held.
 */
export function queueEmptyFinding(state: RunState): string {
  const held = heldWaiting(state)
  if (held.length === 0) return PLAIN_FINDING
  const facts: RecapFacts = {
    expected: [], present: [], dropped: [], unstarted: held.map((row) => row.task), held, complete: false,
  }
  return missingLine(facts).replace(/^This is not a clean run\. /, '')
}

/**
 * Every slot `queue-empty` needs, each from the run, the config, or a string that says it is not measured.
 * The daemon reads no five-hour window, week or pool figure yet, and never invents one.
 */
export function queueEmptySlots(state: RunState, context: QueueEmptyContext, run: string): PromptSlots {
  return {
    runId: String(state.runId ?? run),
    queuePath: join(context.folder, 'queue', context.lane),
    finding: queueEmptyFinding(state),
    pools: `Pools: ${NOT_MEASURED}; the planner reads each pool before it adds rows for one.`,
    refill: runnerRefill,
    windowLeft: NOT_MEASURED,
    until: state.deadline === null ? 'none (this lane has no cutoff)' : new Date(state.deadline).toISOString(),
    answerPath: join(context.controlDir, `${PROMPT_ID}.json`),
    promptId: PROMPT_ID,
    week: NOT_MEASURED,
    weekCap: NOT_MEASURED,
    weekDay: NOT_MEASURED,
    weekResets: NOT_MEASURED,
    weekNote: ` The daemon does not read the week, so the planner sizes new rows against a figure it reads itself.`,
  }
}

export type QueueEmptyDependencies = {
  readonly log: EventLog
  /** The run state a replay starts from. */
  readonly seed: RunState
  readonly clock: () => number
  readonly run: string
  /** The desk's name. */
  readonly name: string
  readonly context: QueueEmptyContext
  /** Put the rendered text to the desk and name who received it. A throw is logged `prompt.undelivered`. */
  readonly send: (body: string) => Promise<string>
  /**
   * The config's run-pane preamble and skill map. Given, the whole prompt is sent (`promptText`),
   * with the skill for `queue-empty` named in its last line; absent, the body alone, as before.
   */
  readonly prompts?: {
    readonly preamble?: string | undefined
    readonly skills?: Readonly<Record<string, string>> | undefined
    readonly fragments?: Readonly<Record<string, string>> | undefined
  }
}

const FROM_THE_DAEMON = { kind: 'core', rule: ruleId('daemon-feed-queue') } as const

/**
 * The hook for `wake queue-empty`: build the slots from the run, send once, log `prompt.sent`.
 *
 * **Once is the decider's, not this hook's.** `askAgain` offers the wake only while no send of
 * this ask has landed (and fewer than `RESEND_CAP` tried), and a queue edit voids the ask. The
 * count comes from `prompt.sent` in the run log, so a restart over the same log keeps it. The
 * hook re-reads the same fold before it sends, so a wake that arrives after a send landed does
 * nothing.
 *
 * A failed send is logged and returned from, never thrown: the tick goes on and the decider
 * offers the wake again next tick, as it does for any ask that has not landed.
 *
 * The put seam: `prompt.putting` is appended just before `send`, so a kill between the put and
 * `prompt.sent` is read back as sent on restart.
 */
export function queueEmptyWake(deps: QueueEmptyDependencies): () => Promise<void> {
  return async () => {
    const state = await deps.log.replay(deps.seed)
    if ((state.asked['queue-empty']?.landed ?? 0) > 0) return
    const slots = queueEmptySlots(state, deps.context, deps.run)
    const body = deps.prompts === undefined
      ? render(promptFor('queue-empty'), slots).body
      : promptText(render(promptFor('queue-empty'), slots, deps.prompts.preamble ?? '', deps.prompts.skills?.['queue-empty'] ?? null, runPaneFragments('queue-empty', deps.prompts.fragments)))
    let target = namesFor(deps.name).runPane
    try {
      target = await deps.send(body)
      await deps.log.append({
        at: instant(deps.clock()), kind: 'prompt.sent', prompt: 'queue-empty', to: agentName(target), slots,
        origin: FROM_THE_DAEMON, causedBy: state.recent.at(-1)?.id ?? null,
      })
    } catch (error) {
      await deps.log.append({
        at: instant(deps.clock()), kind: 'prompt.undelivered', prompt: 'queue-empty', to: agentName(target),
        why: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/** `{finding}` for an idle pool: the rows the run holds wait on full pools, and none can use this one. */
export const idlePoolFinding = (pool: string): string =>
  `Pool ${pool} is idle, and no queued row can run on it. The rows still queued wait for slots in full pools, so nothing is missing from them.`

/**
 * The idle-pool ask (`idlePoolAsks`): `queue-empty` for one pool, sent to a helper and never to the run
 * pane or the chat, and logged with an `idlePool` slot so the fold marks the pool asked for this stretch.
 * `send` must put the body to a helper and name it. A failed send is logged and asked again next tick.
 */
export function idlePoolWake(deps: QueueEmptyDependencies): (pool: string) => Promise<void> {
  return async (pool) => {
    const state = await deps.log.replay(deps.seed)
    if ((state.idlePoolsAsked ?? []).includes(pool)) return
    const base = queueEmptySlots(state, deps.context, deps.run)
    const slots: PromptSlots = {
      ...base,
      finding: idlePoolFinding(pool),
      pools: `Pool ${pool} has every slot free. Add rows that name it if there is work for it; if not, leave it.`,
      refill: idlePoolRefill(deps.name),
    }
    const body = deps.prompts === undefined
      ? render(promptFor('queue-empty'), slots).body
      : promptText(render(promptFor('queue-empty'), slots, deps.prompts.preamble ?? '', deps.prompts.skills?.['queue-empty'] ?? null, runPaneFragments('queue-empty', deps.prompts.fragments)))
    let target = String(helperName(agentName(deps.name), helperSlugFor('queue-empty', null), 'queue-empty'))
    try {
      target = await deps.send(body)
      await deps.log.append({
        at: instant(deps.clock()), kind: 'prompt.sent', prompt: 'queue-empty', to: agentName(target), slots: { ...slots, idlePool: pool },
        origin: FROM_THE_DAEMON, causedBy: state.recent.at(-1)?.id ?? null,
      })
    } catch (error) {
      await deps.log.append({
        at: instant(deps.clock()), kind: 'prompt.undelivered', prompt: 'queue-empty', to: agentName(target),
        why: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
