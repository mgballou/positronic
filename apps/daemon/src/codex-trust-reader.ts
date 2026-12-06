import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'

import { readText } from '../../../packages/runtime/src/index.js'
import type { EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { pinnedChainFor, queueView, sourceId } from '../../../packages/deciding/src/index.js'
import { codexTrustFor, isCodexTrustHold, parseCodexProjects } from '../../../packages/deciding/src/codex-trust.js'
import type { CodexProjects, CodexTrustProbe } from '../../../packages/deciding/src/codex-trust.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

const FROM_TRUST_GATE = { kind: 'source', source: sourceId('daemon-codex-trust-gate') } as const
const GIT_TIMEOUT_MS = 5_000

/**
 * The `[projects]` entries of a Codex `config.toml`, or `null` when the file is
 * missing or unreadable. Nothing is written: Codex trust is the person's
 * setting, and `positronic install` writes the instance folder's entry once.
 */
export async function readCodexProjects(file: string): Promise<CodexProjects | null> {
  try {
    const text = await readText(file)
    return text === null ? null : parseCodexProjects(text)
  } catch {
    return null
  }
}

const realOf = async (path: string): Promise<string> => {
  try { return await realpath(path) } catch { return path }
}

/**
 * The root of the git repository holding `cwd`, as Codex reads it. A checkout
 * and each of its linked worktrees share `<main>/.git` as the common
 * directory, so its parent is the main checkout. A submodule's common
 * directory sits under `.git/modules/`, a bare repo's is the repo itself, and
 * a directory outside git has none: each gets no root.
 */
async function gitRootOf(cwd: string): Promise<string | null> {
  const common = await new Promise<string | null>((done) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
      const line = stdout.trim()
      done(error !== null || line === '' ? null : line)
    })
  })
  if (common === null || !isAbsolute(common) || basename(common) !== '.git') return null
  return dirname(common)
}

/** What Codex's lookup needs to know about a directory: its real path and its git root. */
export async function trustProbeFor(cwd: string): Promise<CodexTrustProbe> {
  if (!isAbsolute(cwd)) return { cwd, realCwd: cwd, root: null, realRoot: null }
  const root = await gitRootOf(cwd)
  return { cwd, realCwd: await realOf(cwd), root, realRoot: root === null ? null : await realOf(root) }
}

/**
 * Hold a waiting Codex row whose cwd Codex does not trust, and lift the hold
 * once it does. Run each tick before `decide`, beside the disk and path gates.
 *
 * A held row is not startable, so it takes no lock, no pane and no seat from
 * the rows behind it. The hold is a `task.held` with a reason that names the
 * directory, the file and the root it looked up; a row on any other harness is
 * never measured, and a row another gate holds keeps that hold. The file is
 * read only when a Codex row waits or a trust hold stands. Returns whether the
 * log changed, so the caller replays before it decides.
 */
export async function gateCodexTrust(input: {
  readonly state: RunState
  readonly log: EventLog
  readonly folder: string
  /** `<roots.codex>/config.toml`: the file Codex reads, since Positronic sets `CODEX_HOME`. */
  readonly configFile: string
  readonly now: Instant
  readonly readProjects?: (file: string) => Promise<CodexProjects | null>
  readonly probe?: (cwd: string) => Promise<CodexTrustProbe>
}): Promise<boolean> {
  const { state, log, folder, configFile, now } = input
  const base = { at: now, origin: FROM_TRUST_GATE, causedBy: state.recent.at(-1)?.id ?? null }
  const standing = new Map((state.heldRows ?? []).filter((row) => isCodexTrustHold(row.why)).map((row) => [String(row.task), row]))
  const otherHold = new Set((state.heldRows ?? []).filter((row) => !isCodexTrustHold(row.why)).map((row) => String(row.task)))
  const waiting = queueView(state).flatMap((queued) =>
    queued.kind === 'pending' && !state.started.includes(queued.task.id) ? [queued.task] : [])
  const codex = waiting.filter((task) => {
    const first = pinnedChainFor(task, state.taskAgents, state.taskKind ?? 'claude', state.pools)[0]
    return (first?.kind ?? state.taskKind ?? 'claude') === 'codex'
  })
  const measured = new Set(codex.map((task) => String(task.id)).filter((id) => !otherHold.has(id)))

  let changed = false
  // A hold on a row that started, was dropped or no longer runs on Codex has nothing left to lift it.
  for (const [id, hold] of standing) {
    if (measured.has(id)) continue
    await log.append({ ...base, kind: 'task.unheld', task: hold.task } satisfies EventDraft)
    standing.delete(id)
    changed = true
  }
  if (measured.size === 0) return changed

  const projects = await (input.readProjects ?? readCodexProjects)(configFile)
  const probe = input.probe ?? trustProbeFor
  for (const task of codex) {
    const id = String(task.id)
    if (!measured.has(id)) continue
    const cwd = String(task.cwd ?? folder)
    const verdict = codexTrustFor(projects, await probe(cwd), configFile)
    const hold = standing.get(id)
    if (verdict.trusted) {
      if (hold === undefined) continue
      await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      changed = true
    } else if (hold?.why !== verdict.why) {
      // A changed reason replaces the old hold: release, then hold again.
      if (hold !== undefined) await log.append({ ...base, kind: 'task.unheld', task: task.id } satisfies EventDraft)
      await log.append({ ...base, kind: 'task.held', task: task.id, cwd, file: configFile, why: verdict.why } satisfies EventDraft)
      changed = true
    }
  }
  return changed
}
