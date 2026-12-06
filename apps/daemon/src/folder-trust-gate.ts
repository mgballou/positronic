import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { pinnedChainFor, queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { folderTrustFor, isFolderTrustHold, isUnrecordedTrustKind } from '../../../packages/deciding/src/folder-trust.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

const FROM_FOLDER_GATE = { kind: 'source', source: sourceId('daemon-folder-trust-gate') } as const

/** A path as written, resolved, and real when it exists, so a symlinked spelling still matches. */
async function spellings(path: string): Promise<readonly string[]> {
  const resolved = resolve(path)
  const real = await realpath(resolved).catch(() => resolved)
  return [...new Set([path, resolved, real])]
}

/**
 * Hold a waiting Cursor, Copilot, OpenCode or Pi row whose folder is neither the
 * instance folder nor listed under `trustedFolders`, and lift the hold once it
 * is (FM-PM-02). Run each tick before `decide`, beside the Codex trust gate.
 *
 * A held row takes no lock, pane or seat. The hold is a `task.held` whose
 * reason names the folder, the config key and an example line. A row on any
 * other harness is never measured here, and a row another gate holds keeps that
 * hold. Returns whether the log changed, so the caller replays before it decides.
 */
export async function gateFolderTrust(input: {
  readonly state: RunState
  readonly log: EventLog
  /** The instance folder; its own `positronic.config.json` lists the trusted folders. */
  readonly folder: string
  readonly trustedFolders: readonly string[]
  readonly now: Instant
}): Promise<boolean> {
  const { state, log, folder, now } = input
  const base = { at: now, origin: FROM_FOLDER_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  const configFile = resolve(folder, 'positronic.config.json')
  const standing = new Map((state.heldRows ?? []).filter((row) => isFolderTrustHold(row.why)).map((row) => [String(row.task), row]))
  const otherHold = new Set((state.heldRows ?? []).filter((row) => !isFolderTrustHold(row.why)).map((row) => String(row.task)))
  const waiting = queueView(state).flatMap((queued) =>
    queued.kind === 'pending' && !state.started.includes(queued.task.id) ? [queued.task] : [])
  const measured = waiting.flatMap((task) => {
    const kind = pinnedChainFor(task, state.taskAgents, state.taskKind ?? 'claude', state.pools)[0]?.kind ?? state.taskKind ?? 'claude'
    return isUnrecordedTrustKind(kind) && !otherHold.has(String(task.id)) ? [{ task, kind }] : []
  })
  const ids = new Set(measured.map(({ task }) => String(task.id)))

  let changed = false
  // A hold on a row that started, was dropped or moved to another harness has nothing left to lift it.
  for (const [id, hold] of standing) {
    if (ids.has(id)) continue
    await log.append({ ...base, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    changed = true
  }
  if (measured.length === 0) return changed

  const instanceFolder = await spellings(folder)
  const trustedFolders = (await Promise.all(input.trustedFolders.map(spellings))).flat()
  for (const { task, kind } of measured) {
    const cwd = String(task.cwd ?? folder)
    const verdict = folderTrustFor({ kind, cwd: await spellings(cwd), instanceFolder, trustedFolders, configFile })
    const hold = standing.get(String(task.id))
    if (verdict.trusted) {
      if (hold === undefined) continue
      await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      changed = true
    } else if (hold?.why !== verdict.why) {
      if (hold !== undefined) await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      await log.append({ ...base, kind: 'task.held', task: task.id, cwd, file: configFile, why: verdict.why } satisfies EventDraft)
      changed = true
    }
  }
  return changed
}
