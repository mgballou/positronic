import { stat } from 'node:fs/promises'

import type { EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { isCodexTrustHold } from '../../../packages/deciding/src/codex-trust.js'
import { isFolderTrustHold } from '../../../packages/deciding/src/folder-trust.js'
import { isPaneAgentHold } from '../../../packages/deciding/src/pane-agent.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

const FROM_MISSING_FOLDER_GATE = { kind: 'source', source: sourceId('daemon-missing-folder-gate') } as const

export const MISSING_FOLDER_HOLD_PREFIX = 'missing-folder'
export const isMissingFolderHold = (why: string): boolean => why.startsWith(MISSING_FOLDER_HOLD_PREFIX)

/**
 * Whether a folder exists. Only "no such entry" counts as missing: a folder
 * the daemon cannot read is still there, and the harness will say what it
 * cannot do with it.
 */
export async function folderExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

/**
 * Hold a waiting row, on any harness, whose folder does not exist, and lift
 * the hold once it does. Run each tick before the trust gates.
 *
 * Every trust check asks about a folder and answers "not trusted" for one that
 * is not there: on 15 December three Codex rows held as `trust-codex: Codex
 * does not trust <path>` had no working tree at all, and the reason pointed the
 * reader at `config.toml` instead of the missing tree. This gate says the
 * folder is missing, and takes the row over from a trust hold that said
 * otherwise. A row another gate holds for a different reason (disk, paths, a
 * refused start) keeps that hold.
 *
 * A held row takes no lock, pane or seat. Returns whether the log changed, so
 * the caller replays before it decides.
 */
export async function gateMissingFolder(input: {
  readonly state: RunState
  readonly log: EventLog
  /** The instance folder: the cwd of a row that names none. */
  readonly folder: string
  readonly now: Instant
  readonly exists?: (path: string) => Promise<boolean>
}): Promise<boolean> {
  const { state, log, folder, now } = input
  const exists = input.exists ?? folderExists
  const base = { at: now, origin: FROM_MISSING_FOLDER_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  const held = new Map((state.heldRows ?? []).map((row) => [String(row.task), row]))
  const yields = (why: string): boolean => isMissingFolderHold(why) || isCodexTrustHold(why) || isFolderTrustHold(why) || isPaneAgentHold(why)
  const waiting = queueView(state).flatMap((queued) =>
    queued.kind === 'pending' && !state.started.includes(queued.task.id) && !(held.has(String(queued.task.id)) && !yields(held.get(String(queued.task.id))?.why ?? ''))
      ? [queued.task]
      : [])
  const measured = new Set(waiting.map((task) => String(task.id)))

  let changed = false
  // A hold on a row that started or left the queue has nothing left to lift it.
  for (const [id, hold] of held) {
    if (!isMissingFolderHold(hold.why) || measured.has(id)) continue
    await log.append({ ...base, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    changed = true
  }

  for (const task of waiting) {
    const cwd = String(task.cwd ?? folder)
    const hold = held.get(String(task.id))
    if (await exists(cwd)) {
      if (hold === undefined || !isMissingFolderHold(hold.why)) continue
      await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      changed = true
      continue
    }
    const why = `${MISSING_FOLDER_HOLD_PREFIX}: ${cwd} does not exist; the row waits until the folder does`
    if (hold?.why === why) continue
    if (hold !== undefined) await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
    await log.append({ ...base, kind: 'task.held', task: task.id, cwd, file: '', why } satisfies EventDraft)
    changed = true
  }
  return changed
}
