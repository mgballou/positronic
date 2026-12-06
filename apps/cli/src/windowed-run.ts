import { homedir } from 'node:os'
import type { InstallConfig } from './install-config.js'
import { laneWindow } from './lane-window.js'
import { refuseIfFenced } from './cutover-marker.js'
import { boot } from '../../daemon/src/main.js'
import type { BootDependencies } from '../../daemon/src/main.js'
import { runSession } from '../../daemon/src/run-loop.js'

type Lane = InstallConfig['lanes'][number]

export type WindowedRunOptions = {
  /** A person's start before the window opens. The scheduled job never passes it. */
  readonly early?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly signal?: AbortSignal
  readonly daemon?: BootDependencies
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
export async function windowedRun(config: InstallConfig, lane: Lane, options: WindowedRunOptions = {}): Promise<string> {
  const env = options.env ?? process.env
  await refuseIfFenced(config.name, env, env.HOME ?? homedir(), 'schedule run')
  const now = new Date((options.now ?? Date.now)())
  const window = laneWindow(lane, config.lanes, now)
  const beforeWindow = now.getTime() >= window.end.getTime()
  if (beforeWindow ? options.early !== true : !window.run) {
    return `Lane ${lane.name} skipped: ${beforeWindow ? 'its window has not opened; start early with --early' : 'fewer than 2 hours remain or lane is off'}.\n`
  }
  const session = await boot(['--config', config.folder, '--lane', lane.name], env, { ...options.daemon, ...(options.now === undefined ? {} : { now: options.now }) })
  if ('kind' in session) {
    return session.reason === 'live'
      ? `Lane ${lane.name} already runs as ${session.run} under pid ${session.pid}; this start joins it.\n`
      : `Lane ${lane.name} already ran as ${session.run} in this window; nothing started.\n`
  }
  const run = String(session.run)
  process.stdout.write(`Lane ${lane.name} running as ${run}.\n`)
  const end = await runSession(session, { exitWhenEnded: true, ...(options.signal === undefined ? {} : { signal: options.signal }) })
  if (end === 'failed') throw new Error(`Lane ${lane.name} run ${run} stopped on a daemon fault; repeat positronic schedule run --folder ${config.folder} --lane ${lane.name} to resume it`)
  return end === 'ended' ? `Lane ${lane.name} run ${run} ended.\n` : `Lane ${lane.name} run ${run} stopped by signal; running agents preserved.\n`
}
