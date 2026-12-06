import { join } from 'node:path'

import { readText } from '../../../packages/runtime/src/index.js'
import type { EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { pinnedChainFor, poolAgentFor, poolFor, queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { PANE_AGENT_HOLD, allowlistWhy, claudeLoginWhy, isPaneAgentHold, namesPaneAgent } from '../../../packages/deciding/src/pane-agent.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

const FROM_PANE_AGENT_GATE = { kind: 'source', source: sourceId('daemon-pane-agent-gate') } as const

/** A file as text, or `null` when it is missing or cannot be read. Nothing is written. */
export async function readPaneFile(path: string): Promise<string | null> {
  try { return await readText(path) } catch { return null }
}

/**
 * **FM-PM-04 before the start: hold a waiting Claude row whose pool's
 * allowlist or login is not there, and lift the hold once it is.** Run each
 * tick before `decide`, beside the Codex trust gate.
 *
 * Measured only for a row whose first link runs on Claude in a pool that names
 * a mode or an allowlist (`poolAgentFor`). The allowlist file must parse with a
 * `permissions.allow` list, and the login the pane will read
 * (`CLAUDE_CONFIG_DIR` in the link's `env`, else `home`) must have a
 * `.claude.json` the launcher can record the folder's trust in. A held row
 * takes no lock, pane or seat; its `task.held` names the file. The launcher
 * checks the argv and the recorded trust again at the start
 * (`apps/cli/src/herdr-task.ts`). Returns whether the log changed.
 */
export async function gatePaneAgents(input: {
  readonly state: RunState
  readonly log: EventLog
  readonly folder: string
  readonly home: string
  readonly now: Instant
  readonly read?: (path: string) => Promise<string | null>
}): Promise<boolean> {
  const { state, log, folder, home, now } = input
  const read = input.read ?? readPaneFile
  const base = { at: now, origin: FROM_PANE_AGENT_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  const standing = new Map((state.heldRows ?? []).filter((row) => isPaneAgentHold(row.why)).map((row) => [String(row.task), row]))
  const otherHold = new Set((state.heldRows ?? []).filter((row) => !isPaneAgentHold(row.why)).map((row) => String(row.task)))
  const fallbackKind = state.taskKind ?? 'claude'
  const measured = queueView(state).flatMap((queued) => {
    const task = queued.task
    if (queued.kind !== 'pending' || state.started.includes(task.id) || otherHold.has(String(task.id))) return []
    const first = pinnedChainFor(task, state.taskAgents, fallbackKind, state.pools)[0]
    const kind = first?.kind ?? fallbackKind
    const agent = first === undefined ? undefined : poolAgentFor(poolFor(first, kind), state.pools)
    return kind === 'claude' && namesPaneAgent(agent)
      ? [{ task, agent, login: join(first?.env?.['CLAUDE_CONFIG_DIR'] || home, '.claude.json') }]
      : []
  })

  let changed = false
  // A hold on a row that started, left the queue or no longer runs a checked Claude pool has nothing left to lift it.
  for (const [id, hold] of standing) {
    if (measured.some((row) => String(row.task.id) === id)) continue
    await log.append({ ...base, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    changed = true
  }
  for (const { task, agent, login } of measured) {
    const reason = (agent.settings === undefined ? null : allowlistWhy(agent.settings, await read(agent.settings))) ??
      claudeLoginWhy(login, await read(login))
    const why = reason === null ? null : `${PANE_AGENT_HOLD}: ${reason}`
    const hold = standing.get(String(task.id))
    if (why === null) {
      if (hold === undefined) continue
      await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      changed = true
    } else if (hold?.why !== why) {
      // A changed reason replaces the old hold: release, then hold again.
      if (hold !== undefined) await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      await log.append({
        ...base, kind: 'task.held', task: task.id, cwd: String(task.cwd ?? folder), file: agent.settings ?? login, why,
      } satisfies EventDraft)
      changed = true
    }
  }
  return changed
}
