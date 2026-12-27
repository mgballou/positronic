import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { weeklyStateFile, weeklyTemplateFile } from '../../../packages/runtime/src/weekly-files.js'
import { readConfig, type InstallConfig } from './install-config.js'
import { stateDir } from './control.js'
import { machineLocks, defaultLocksRoot } from '../../../packages/locks/src/index.js'
import { claimDaemonActivity, claimRun } from '../../daemon/src/claim.js'
import { WeeklyController } from '../../daemon/src/weekly.js'
import { chatReportsDir, herdrChatReportBack, reportRunToChat } from '../../daemon/src/report-back.js'
import { windowedRun } from './windowed-run.js'
import { restartOn, scheduledChecks, startingRelease, StoppedEarly, stoppedBeforeRun, stoppedEarly, stopSignal, takeHandover, type Carried } from './release-handover.js'
import { ReleaseRestart } from '../../daemon/src/release-restart.js'

export class ScheduleUsageError extends Error {}

const handOver = async (...args: Parameters<typeof restartOn>) => ({ code: await restartOn(...args), stdout: '' })
const stopped = (signal: AbortSignal) => stoppedBeforeRun(String(signal.reason))

/** Real scheduler entry: persisted state, wall clock, one-second polling, no inference at the desk. */
export async function weeklyCommand(args: readonly string[]): Promise<string | { code: number; stdout: string }> {
  if (args[0] === 'check' && args.length === 2) {
    const template = await weeklyTemplateFile.read(args[1]!)
    if (template === null) throw new Error('Missing weekly template')
    return `Weekly template valid: ${template.runs.length} runs; ${template.workTypes.join(', ')}.\n`
  }
  const folderIndex = args.indexOf('--folder'), laneIndex = args.indexOf('--lane')
  const early = args.includes('--early'), fresh = args.includes('--fresh')
  if (args[0] !== 'run' || args.length !== 5 + (early ? 1 : 0) + (fresh ? 1 : 0) || folderIndex < 0 || laneIndex < 0 ||
      !args[folderIndex + 1] || !args[laneIndex + 1] || args[folderIndex + 1]!.startsWith('--') || args[laneIndex + 1]!.startsWith('--')) throw new ScheduleUsageError('usage: positronic schedule check <template> | schedule run --folder <folder> --lane <lane> [--early] [--fresh]')
  const { signal, dispose } = stopSignal()
  try {
    let carried: Carried
    let config: InstallConfig
    try {
      const { runtime, ...start } = await startingRelease(args[folderIndex + 1]!, takeHandover())
      if (signal.aborted) return stopped(signal)
      if (runtime !== undefined) return await handOver(runtime, start)
      carried = start
      config = await readConfig(args[folderIndex + 1]!)
    } catch (error) {
      if (signal.aborted) return stopped(signal)
      throw error
    }
    const lane = config.lanes.find(lane => lane.name === args[laneIndex + 1])
    if (lane?.weekly === undefined && signal.aborted) return stopped(signal)
    if (lane === undefined || !lane.on && !await leftRunsOpen(config, lane)) throw new Error('Name an enabled lane')
    if (lane.weekly === undefined) {
      try {
        return await windowedRun(config, lane, { early, fresh, signal, checkRelease: scheduledChecks(config.folder, carried.note, signal), firedAt: carried.firedAt })
      } catch (error) {
        if (error instanceof StoppedEarly) return stopped(signal)
        if (!(error instanceof ReleaseRestart)) throw error
        return signal.aborted ? stopped(signal) : await handOver(error.runtime, { note: error.note, firedAt: carried.firedAt })
      }
    }
    if (early || fresh) throw new ScheduleUsageError(`${early ? '--early' : '--fresh'} applies to a lane with a window, not a weekly lane`)
    return await runWeekly(config, lane.name, lane.weekly, carried, signal, !lane.on)
  } finally {
    dispose()
  }
}

const scheduleFolder = (config: InstallConfig, lane: string): string => join(stateDir(config.name, process.env), 'schedule', lane)

/** Whether a weekly lane that is off still has a run its controller must watch: agents can outlive the switch and the controller. */
async function leftRunsOpen(config: InstallConfig, lane: InstallConfig['lanes'][number]): Promise<boolean> {
  if (lane.weekly === undefined) return false
  const state = await weeklyStateFile.read(join(scheduleFolder(config, lane.name), 'state.json'))
  return state?.runs.some(run => !run.closed) === true
}

async function runWeekly(
  config: InstallConfig, name: string, weekly: NonNullable<InstallConfig['lanes'][number]['weekly']>, carried: Carried, signal: AbortSignal,
  /** The lane is off: watch the runs it left open, start nothing, and end with the last of them. */
  draining: boolean,
): Promise<string | { code: number; stdout: string }> {
  if (signal.aborted) return stoppedEarly
  const template = await weeklyTemplateFile.read(weekly.template)
  if (signal.aborted) return stoppedEarly
  if (template === null) throw new Error('Missing weekly template')
  const home = process.env.HOME ?? homedir()
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(process.env, home) })
  // A machine claim also prevents two weekly controllers from independently granting five seats.
  const claims = await claimRun(locks, 'weekly-scheduler', 'machine', `${config.name}-${name}`)
  let activity: Awaited<ReturnType<typeof claimDaemonActivity>> | undefined
  let laneClaims: Awaited<ReturnType<typeof claimRun>> | undefined
  let controller: WeeklyController | undefined
  let restart: ReleaseRestart
  try {
    if (signal.aborted) return stoppedEarly
    activity = await claimDaemonActivity(locks, config.name)
    if ((await readConfig(config.folder)).name !== config.name) throw new Error('Instance renamed; restart the weekly scheduler')
    laneClaims = await claimRun(locks, config.name, name, `weekly-controller-${name}`)
    if (signal.aborted) return stoppedEarly
    const report = herdrChatReportBack(config, chatReportsDir(stateDir(config.name, process.env)))
    controller = await WeeklyController.open({ config, lane: name, template, queue: weekly.queue,
      directory: scheduleFolder(config, name), env: process.env,
      dependencies: { notify: async (body, id) => {
        if (!await reportRunToChat({ origin: 'run', status: 'blocked', instance: config.name, body, resolver: report.resolver, deliver: (pane, reportBody) => report.deliver(pane, reportBody, id) })) throw new Error('Could not deliver scheduler alert')
      }, beforeRun: scheduledChecks(config.folder, carried.note, signal) },
    })
    process.stdout.write(`${draining ? `Lane ${name} is off. Watching the work it left running; nothing new starts.` : 'Weekly scheduler running.'} Status: ${join(scheduleFolder(config, name), 'status.html')}\n`)
    let heartbeatAt = 0
    while (!signal.aborted) {
      if (Date.now() >= heartbeatAt) {
        if (!(await claims.lane.heartbeat()) || !(await claims.run.heartbeat())) throw new Error('Lost weekly scheduler claim')
        if (!(await laneClaims.lane.heartbeat()) || !(await laneClaims.run.heartbeat())) throw new Error('Lost weekly lane claim')
        for (const session of controller.sessions.values()) {
          if (!(await session.laneClaim.heartbeat()) || !(await session.runClaim.heartbeat())) throw new Error('Lost titled run claim')
        }
        heartbeatAt = Date.now() + 30_000
      }
      // An alert held for a busy chat goes out here; a chat that cannot be asked is tried again next turn.
      await report.flush().catch(() => undefined)
      await controller.tick()
      if (draining && controller.drained) return `Lane ${name} is off and its work has ended; weekly scheduler stopped.\n`
      await delay(1000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
    }
    return 'Weekly scheduler stopped; running agents preserved.\n'
  } catch (error) {
    if (error instanceof StoppedEarly) return stoppedEarly
    if (!(error instanceof ReleaseRestart)) throw error
    restart = error
  } finally {
    try { await controller?.close() } finally {
      try { await laneClaims?.release() } finally {
        try { await activity?.release() } finally { await claims.release() }
      }
    }
  }
  return signal.aborted ? stoppedEarly : handOver(restart.runtime, { note: restart.note, firedAt: carried.firedAt })
}
