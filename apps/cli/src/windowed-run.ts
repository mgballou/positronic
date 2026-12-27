import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { InstallConfig } from './install-config.js'
import { stoppedBeforeRun } from './release-handover.js'
import { laneWindow } from './lane-window.js'
import { repairCommand } from './repair-command.js'
import { refuseIfFenced } from './cutover-marker.js'
import { boot, runForLane, stateRoot } from '../../daemon/src/main.js'
import type { BootDependencies } from '../../daemon/src/main.js'
import { exitCode } from '../../daemon/src/exit-code.js'
import { runWithExit } from '../../daemon/src/run-loop.js'
import { ReleaseRestart } from '../../daemon/src/release-restart.js'
import type { ReleaseCheck } from '../../daemon/src/release-restart.js'
import { absPath, instant, runId, WRAP_UP_GRACE } from '../../../packages/deciding/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'

type Lane = InstallConfig['lanes'][number]

export type WindowedRunOptions = {
  /** A person's start before the window opens. The scheduled job never passes it. */
  readonly early?: boolean
  /**
   * Start a new run when the window's run has stopped or wedged: the next free
   * `<date>-<lane>-<n>`. A live run still refuses it, since a named run never makes way.
   */
  readonly fresh?: boolean
  /** When this start began, if it has waited for a release update since. A window with room then still has it, until it closes. */
  readonly firedAt?: number
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly signal?: AbortSignal
  readonly daemon?: BootDependencies
  /** Checks for a newer release before a new run. A run that already has a log is resumed or joined on the release it has. */
  readonly checkRelease?: () => Promise<ReleaseCheck>
}

/**
 * `positronic schedule run --folder <folder> --lane <lane> [--early]` for a lane with a
 * window (`at`, optional `until`) rather than a weekly template.
 *
 * The scheduled fire boots the daemon for the window's run. The run id comes from the
 * window (`<date>-<lane>`), so a start by hand with `--early` before the window opens is
 * that night's run, and the fire that finds it live, or already ended, exits 0 and starts
 * nothing. The process stays up until the run log says `run.ended`, then exits, so the
 * lane is free for the next window.
 *
 * An unfinished timed run takes priority over a new start, including after its window closes.
 * Without `--early` a new run starts only inside its window and with at least two hours
 * left, which keeps a catch-up fire (systemd `Persistent=`, launchd `RunAtLoad`) from
 * starting a night that is nearly over, or one that has not begun.
 */
export async function windowedRun(config: InstallConfig, lane: Lane, options: WindowedRunOptions = {}): Promise<{ code: number; stdout: string }> {
  const env = options.env ?? process.env
  await refuseIfFenced(config.name, env, env.HOME ?? homedir(), 'schedule run')
  const interrupted = () => options.signal?.aborted === true
  const stopped = () => stoppedBeforeRun(String(options.signal?.reason))
  if (interrupted()) return stopped()
  const now = new Date((options.now ?? Date.now)())
  const window = laneWindow(lane, config.lanes, now)
  const beforeWindow = now.getTime() >= window.end.getTime()
  const hadRoom = options.firedAt !== undefined && laneWindow(lane, config.lanes, new Date(options.firedAt)).run
  const canStart = beforeWindow ? options.early === true : window.run || hadRoom
  const root = join(stateRoot(env), config.name)
  const folders = await runFolders(root)
  const current = runForLane(lane, config.lanes, instant(now.getTime()))
  const unfinished = lane.on && options.fresh !== true ? await unfinishedRun(lane, root, folders) : undefined
  if (!canStart && unfinished === undefined) {
    return { code: exitCode.finished, stdout: `Lane ${lane.name} skipped: ${beforeWindow ? 'its window has not opened; start early with --early' : 'fewer than 2 hours remain or lane is off'}.\n` }
  }
  const named = options.fresh === true ? nextFreeRunId(current, folders) : null
  // A one-shot fire must still serve this window after closing an earlier one.
  // During grace (even with --early) the previous window is still the one we resume.
  const earlier = canStart && unfinished !== undefined && unfinished.run !== current
  const stale = earlier &&
    (beforeWindow ? unfinished.deadline + WRAP_UP_GRACE <= now.getTime() : unfinished.deadline <= window.start.getTime())
  // A run whose cutoff reaches into this window may end hours from now, so the window is asked again then.
  const startsNext = () => stale ||
    (earlier && !beforeWindow && laneWindow(lane, config.lanes, new Date((options.now ?? Date.now)())).run)
  for (let resumeRun = unfinished?.run; ; resumeRun = undefined) {
    const known = named === null && folders.has(resumeRun ?? current)
    const check = known ? undefined : await options.checkRelease?.()
    let session
    try {
      if (interrupted()) return stopped()
      if (check?.runtime !== undefined) throw new ReleaseRestart(check.runtime, check.note)
      const dependencies = {
        ...options.daemon,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(check?.note === undefined ? {} : { releaseNote: check.note }),
        ...(resumeRun === undefined ? {} : { resumeRun, makeWayForWindow: stale }),
      }
      // A named run never makes way: while the window's run is live, boot refuses it rather than stopping that run.
      session = named === null
        ? await boot(['--config', config.folder, '--lane', lane.name], env, dependencies)
        : await boot(['--config', config.folder, '--lane', lane.name, '--run', named], env, dependencies)
    } finally { await check?.release() }
    if ('kind' in session) {
      if (interrupted()) return stopped()
      if (session.reason === 'ended' && resumeRun !== undefined && startsNext()) continue
      const stdout = session.reason === 'live'
        ? `Lane ${lane.name} already runs as ${session.run} under pid ${session.pid}; this start joins it.\n`
        : `Lane ${lane.name} already ran as ${session.run} in this window; nothing started.\n`
      return { code: exitCode.finished, stdout }
    }
    const run = String(session.run)
    process.stdout.write(`Lane ${lane.name} running as ${run}.\n`)
    const { end, code } = await runWithExit(session, { exitWhenEnded: true, ...(options.signal === undefined ? {} : { signal: options.signal }) })
    // The exit status is the last run's: ending an earlier one only clears the way for this window's.
    if (end === 'ended' && resumeRun !== undefined && startsNext()) continue
    const prefix = `Lane ${lane.name} run ${run}`
    if (code === exitCode.fault) return { code, stdout: `${prefix} stopped on a daemon fault; repeat ${repairCommand(config, 'schedule run')} --lane ${lane.name} to resume it\n` }
    if (code === exitCode.killed) return { code, stdout: `${prefix} stopped by signal ${options.signal?.reason}; running agents preserved.\n` }
    const outcome = code === exitCode.idle ? ' (idle)' : code === exitCode.unfinished ? ' (unfinished)' : ''
    return { code, stdout: `${prefix} ended${outcome}.\n` }
  }
}

/** The window's own run id, then `-2`, `-3` and on: the first that no run folder holds yet. */
export function nextFreeRunId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}-${n}`)) n += 1
  return `${base}-${n}`
}

async function runFolders(root: string): Promise<ReadonlySet<string>> {
  const entries = await readdir(join(root, 'runs'), { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  return new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name))
}

type TimedRun = { run: string; deadline: number }

/** Use the last claim on this lane. An ended or untimed run supersedes older claims. */
async function unfinishedRun(lane: Lane, root: string, folders: ReadonlySet<string>): Promise<TimedRun | undefined> {
  let latest: { at: number; resume: TimedRun | null } | undefined
  for (const candidate of folders) {
    const events = await FileEventLog.readEvents(absPath(root), runId(candidate))
    const index = events.findLastIndex(event => event.kind === 'run.claimed')
    const claim = events[index]
    if (claim?.kind !== 'run.claimed' || claim.lane !== lane.name || claim.runId !== candidate) continue
    if (latest !== undefined && claim.at <= latest.at) continue
    const ended = events.findLastIndex(event => event.kind === 'run.ended') > index
    // `run until` moves the cutoff after the start, so the later of the two holds.
    const cutoff = events.findLast(event => event.kind === 'run.started' || event.kind === 'run.until_set')
    const deadline = cutoff?.kind === 'run.until_set' ? cutoff.until : cutoff?.kind === 'run.started' ? cutoff.deadline : undefined
    latest = { at: claim.at, resume: !ended && typeof deadline === 'number' ? { run: candidate, deadline } : null }
  }
  return latest?.resume ?? undefined
}
