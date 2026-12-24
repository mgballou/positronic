import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { InstallConfig } from './install-config.js'
import { stoppedBeforeRun } from './release-handover.js'
import { laneWindow } from './lane-window.js'
import { refuseIfFenced } from './cutover-marker.js'
import { boot, runForLane, stateRoot } from '../../daemon/src/main.js'
import type { BootDependencies } from '../../daemon/src/main.js'
import { exitCode } from '../../daemon/src/exit-code.js'
import { runWithExit } from '../../daemon/src/run-loop.js'
import { ReleaseRestart } from '../../daemon/src/release-restart.js'
import type { ReleaseCheck } from '../../daemon/src/release-restart.js'
import { instant } from '../../../packages/deciding/src/index.js'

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
 * Without `--early` the fire runs only inside its window and with at least two hours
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
  if (beforeWindow ? options.early !== true : !window.run && !hadRoom) {
    return { code: exitCode.finished, stdout: `Lane ${lane.name} skipped: ${beforeWindow ? 'its window has not opened; start early with --early' : 'fewer than 2 hours remain or lane is off'}.\n` }
  }
  const named = options.fresh === true ? await freshRunId(config.name, lane, config.lanes, now, env) : null
  const known = named === null && (await runFolders(config.name, env)).has(runForLane(lane, config.lanes, instant(now.getTime())))
  const check = known ? undefined : await options.checkRelease?.()
  let session
  try {
    if (interrupted()) return stopped()
    if (check?.runtime !== undefined) throw new ReleaseRestart(check.runtime, check.note)
    const dependencies = { ...options.daemon, ...(options.now === undefined ? {} : { now: options.now }), ...(check?.note === undefined ? {} : { releaseNote: check.note }) }
    // A named run never makes way: while the window's run is live, boot refuses it rather than stopping that run.
    session = named === null
      ? await boot(['--config', config.folder, '--lane', lane.name], env, dependencies)
      : await boot(['--config', config.folder, '--lane', lane.name, '--run', named], env, dependencies)
  } finally { await check?.release() }
  if ('kind' in session) {
    if (interrupted()) return stopped()
    const stdout = session.reason === 'live'
      ? `Lane ${lane.name} already runs as ${session.run} under pid ${session.pid}; this start joins it.\n`
      : `Lane ${lane.name} already ran as ${session.run} in this window; nothing started.\n`
    return { code: exitCode.finished, stdout }
  }
  const run = String(session.run)
  process.stdout.write(`Lane ${lane.name} running as ${run}.\n`)
  const { code } = await runWithExit(session, { exitWhenEnded: true, ...(options.signal === undefined ? {} : { signal: options.signal }) })
  const prefix = `Lane ${lane.name} run ${run}`
  if (code === exitCode.fault) return { code, stdout: `${prefix} stopped on a daemon fault; repeat positronic schedule run --folder ${config.folder} --lane ${lane.name} to resume it\n` }
  if (code === exitCode.killed) return { code, stdout: `${prefix} stopped by signal ${options.signal?.reason}; running agents preserved.\n` }
  const outcome = code === exitCode.idle ? ' (idle)' : code === exitCode.unfinished ? ' (unfinished)' : ''
  return { code, stdout: `${prefix} ended${outcome}.\n` }
}

/** The window's own run id, then `-2`, `-3` and on: the first that no run folder holds yet. */
export function nextFreeRunId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}-${n}`)) n += 1
  return `${base}-${n}`
}

const runFolders = async (instance: string, env: NodeJS.ProcessEnv): Promise<ReadonlySet<string>> =>
  new Set(await readdir(join(stateRoot(env), instance, 'runs')).catch(() => [] as string[]))

async function freshRunId(instance: string, lane: Lane, lanes: InstallConfig['lanes'], now: Date, env: NodeJS.ProcessEnv): Promise<string> {
  return nextFreeRunId(runForLane(lane, lanes, instant(now.getTime())), await runFolders(instance, env))
}
