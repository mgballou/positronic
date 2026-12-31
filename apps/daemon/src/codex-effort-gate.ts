import type { ChosenAgent, Decided, EventDraft, Instant, RunState, Task } from '../../../packages/deciding/src/index.js'
import { queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { isCodexEffortHold, whyCodexEffortCannotRun } from '../../../packages/deciding/src/codex-effort.js'
import { routingAtLink } from '../../../packages/deciding/src/decide.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import type { CodexModelsReader } from './codex-models.js'
import { chosenAgentAt } from './dispatch.js'

const FROM_EFFORT_GATE = { kind: 'source', source: sourceId('daemon-codex-effort-gate') } as const

type Routing = Extract<Decided['commands'][number], { readonly kind: 'start-task' }>['routing']

/** What the row would start on at this link, when that is Codex at a named effort: the route's answer over the link's. */
function codexStartAt(task: Task, state: RunState, chainIndex: number, routing: Routing): ChosenAgent | null {
  const link = chosenAgentAt(task, state, chainIndex)
  if ((link.kind ?? state.taskKind ?? 'claude') !== 'codex') return null
  const start = routing === undefined ? link : { ...link, model: routing.model, effort: routing.effort }
  return start.effort === undefined ? null : start
}

/**
 * Why Codex cannot take the effort of the link one start command names, or
 * `null`. Admission asks this for every start: a row can fall to a link the
 * gate below did not measure.
 */
export async function codexEffortWhyFor(
  task: Task,
  state: RunState,
  command: Extract<Decided['commands'][number], { readonly kind: 'start-task' }> & { readonly model: string },
  readModels: CodexModelsReader,
): Promise<string | null> {
  const start = codexStartAt(task, state, command.chainIndex ?? command.routing?.chainIndex ?? 0, command.routing)
  return start === null ? null : whyCodexEffortCannotRun({ ...start, model: command.model }, await readModels())
}

/**
 * Hold a waiting row whose first link is Codex at an effort its model does not
 * list, and lift the hold once the row or the list changes. Run each tick
 * before `decide`, beside the Codex trust gate.
 *
 * Such a row would start, take a seat and fail at its first model request. The
 * hold names the model, the effort and the levels it takes. Codex is asked only
 * when a waiting row names an effort. A row another gate holds keeps that hold.
 * Returns whether the log changed, so the caller replays before it decides.
 */
export async function gateCodexEffort(input: {
  readonly state: RunState
  readonly log: EventLog
  /** The instance folder: the cwd of a row that names none. */
  readonly folder: string
  readonly now: Instant
  readonly readModels: CodexModelsReader
}): Promise<boolean> {
  const { state, log, folder, now } = input
  const base = { at: now, origin: FROM_EFFORT_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  const held = new Map((state.heldRows ?? []).map((row) => [String(row.task), row]))
  const reasons = new Map<string, { readonly task: Task; readonly why: string }>()
  for (const { kind, task } of queueView(state)) {
    const hold = held.get(String(task.id))
    if (kind !== 'pending' || state.started.includes(task.id) || (hold !== undefined && !isCodexEffortHold(hold.why))) continue
    const start = codexStartAt(task, state, 0, routingAtLink(task, state, 0))
    const why = start === null ? null : whyCodexEffortCannotRun(start, await input.readModels())
    if (why !== null) reasons.set(String(task.id), { task, why })
  }

  let changed = false
  for (const [id, hold] of held) {
    if (!isCodexEffortHold(hold.why) || reasons.get(id)?.why === hold.why) continue
    await log.append({ ...base, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    changed = true
  }
  for (const [id, { task, why }] of reasons) {
    if (held.get(id)?.why === why) continue
    await log.append({ ...base, kind: 'task.held', task: task.id, cwd: String(task.cwd ?? folder), file: '', why } satisfies EventDraft)
    changed = true
  }
  return changed
}
