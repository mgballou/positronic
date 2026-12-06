import type { InstallConfig, Lane } from './install-config.js'
import type { Command } from './command.js'
import type { SchedulerPlatform } from './scheduler-files.js'
import { jobPrefix } from './scheduler-files.js'
import { jobsReady, laneJobFix, laneJobState } from './scheduler.js'

/** What doctor prints for one enabled lane's job: a problem and the command that fixes it, or loaded. */
export type DoctorLaneState = { readonly loaded: boolean; readonly problem: string; readonly fix: string }

type UnitFileState = 'enabled' | 'disabled' | 'not found'

const field = (error: unknown, key: 'status' | 'stdout' | 'stderr'): unknown =>
  error && typeof error === 'object' && key in error ? (error as Record<string, unknown>)[key] : undefined

/**
 * `systemctl --user is-enabled` for one unit. Exit 1 covers both a disabled unit and, on older systemd,
 * one it cannot find, so the printed state and message decide; newer systemd prints `not-found` and exits 4.
 * Anything else, such as an unreachable user manager, propagates.
 */
function unitFileState(run: Command, unit: string): UnitFileState {
  let stdout: string
  try { stdout = run('systemctl', ['--user', 'is-enabled', unit]) } catch (error) {
    const status = field(error, 'status')
    const printed = String(field(error, 'stdout') ?? '').trim()
    const stderr = String(field(error, 'stderr') ?? '')
    if (/Failed to connect to (?:user scope )?bus/i.test(stderr)) throw error
    if (printed === 'not-found' || status === 4 || (status === 1 && /No such file|not found|does not exist/i.test(stderr))) return 'not found'
    if (status === 1) return 'disabled'
    throw error
  }
  const printed = stdout.trim()
  return printed === 'disabled' ? 'disabled' : printed === 'not-found' ? 'not found' : 'enabled'
}

function unitActive(run: Command, unit: string): boolean {
  try { run('systemctl', ['--user', 'is-active', unit]); return true } catch (error) {
    const status = field(error, 'status')
    if ((status === 3 || status === 4) && !/Failed to connect to (?:user scope )?bus/i.test(String(field(error, 'stderr') ?? ''))) return false
    throw error
  }
}

/**
 * Doctor's reading of a lane job. launchd keeps a disabled job apart from one nobody loaded
 * (`laneJobState`), and Positronic holds a launchd job by booting it out, so it reads as not loaded. On
 * systemd Positronic holds a job with `disable --now` while the run pane is silent, and a unit systemd
 * cannot find also exits 1 or 4: both used to read as disabled and were handed `enable`.
 */
export function doctorLaneState(config: InstallConfig, lane: Lane, platform: SchedulerPlatform, run: Command, uid: string): DoctorLaneState {
  const held = laneJobFix(config, lane, platform, 'not loaded', uid)
  if (platform === 'darwin') {
    const state = laneJobState(config, lane, platform, run, uid)
    return { loaded: state === 'loaded', problem: state, fix: laneJobFix(config, lane, platform, state, uid) }
  }
  const unit = `${jobPrefix(config)}${lane.name}.timer`
  const state = unitFileState(run, unit)
  if (state === 'not found') return { loaded: false, problem: `not loaded: systemd finds no unit ${unit}, so this lane will not fire`, fix: 'systemctl --user daemon-reload, then positronic schedule --folder <folder>' }
  if (state === 'disabled') {
    if (!jobsReady(config, run, [lane])) return { loaded: false, problem: 'held: Positronic disabled this timer until the run pane answers, so this lane will not fire', fix: held }
    return { loaded: false, problem: 'disabled', fix: laneJobFix(config, lane, platform, 'disabled', uid) }
  }
  return unitActive(run, unit) ? { loaded: true, problem: 'loaded', fix: held } : { loaded: false, problem: 'not loaded', fix: held }
}
