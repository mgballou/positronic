import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { weeklyTemplateFile } from '../../../packages/runtime/src/weekly-files.js'
import { readConfig } from './install-config.js'
import { stateDir } from './control.js'
import { machineLocks, defaultLocksRoot } from '../../../packages/locks/src/index.js'
import { claimRun } from '../../daemon/src/claim.js'
import { WeeklyController } from '../../daemon/src/weekly.js'
import { herdrChatReportBack, reportRunToChat } from '../../daemon/src/report-back.js'
import { windowedRun } from './windowed-run.js'
import { exitCode } from '../../daemon/src/exit-code.js'
import { restartOn, scheduledChecks, startingRelease, StoppedEarly, stoppedEarly, stopSignal, takeHandover } from './release-handover.js'
import { ReleaseRestart } from '../../daemon/src/release-restart.js'

export class ScheduleUsageError extends Error {}

const handOver = async (...args: Parameters<typeof restartOn>) => ({ code: await restartOn(...args), stdout: '' })
const stopped = (signal: AbortSignal) => ({ code: exitCode.killed, stdout: `Stopped by ${signal.reason} during the release check; no run started.\n` })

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
  const { runtime: pinned, ...carried } = await startingRelease(args[folderIndex + 1]!, takeHandover())
  if (pinned !== undefined) return handOver(pinned, carried)
  const config = await readConfig(args[folderIndex + 1]!)
  const lane = config.lanes.find(lane => lane.name === args[laneIndex + 1] && lane.on)
  if (lane === undefined) throw new Error('Name an enabled lane')
  if (lane.weekly === undefined) {
    const signal = stopSignal()
    return windowedRun(config, lane, { early, fresh, signal, checkRelease: scheduledChecks(config.folder, carried.note, signal), firedAt: carried.firedAt }).catch((error: unknown) => {
      if (error instanceof StoppedEarly) return stopped(signal)
      if (!(error instanceof ReleaseRestart)) throw error
      return signal.aborted ? stopped(signal) : handOver(error.runtime, { note: error.note, firedAt: carried.firedAt })
    })
  }
  if (early || fresh) throw new ScheduleUsageError(`${early ? '--early' : '--fresh'} applies to a lane with a window, not a weekly lane`)
  const template = await weeklyTemplateFile.read(lane.weekly.template)
  if (template === null) throw new Error('Missing weekly template')
  const home = process.env.HOME ?? homedir()
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(process.env, home) })
  // A machine claim also prevents two weekly controllers from independently granting five seats.
  const claims = await claimRun(locks, 'weekly-scheduler', 'machine', `${config.name}-${lane.name}`)
  let laneClaims: Awaited<ReturnType<typeof claimRun>> | undefined
  let controller: WeeklyController | undefined
  let restart: ReleaseRestart
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    laneClaims = await claimRun(locks, config.name, lane.name, `weekly-controller-${lane.name}`)
    const report = herdrChatReportBack(config)
    controller = await WeeklyController.open({ config, lane: lane.name, template, queue: lane.weekly.queue,
      directory: join(stateDir(config.name, process.env), 'schedule', lane.name), env: process.env,
      dependencies: { notify: async body => {
        if (!await reportRunToChat({ origin: 'run', status: 'blocked', instance: config.name, body, resolver: report.resolver, deliver: report.deliver })) throw new Error('Could not deliver scheduler alert')
      }, beforeRun: scheduledChecks(config.folder, carried.note, abort.signal) },
    })
    process.stdout.write(`Weekly scheduler running. Status: ${join(stateDir(config.name, process.env), 'schedule', lane.name, 'status.html')}\n`)
    let heartbeatAt = 0
    while (!abort.signal.aborted) {
      if (Date.now() >= heartbeatAt) {
        if (!(await claims.lane.heartbeat()) || !(await claims.run.heartbeat())) throw new Error('Lost weekly scheduler claim')
        if (!(await laneClaims.lane.heartbeat()) || !(await laneClaims.run.heartbeat())) throw new Error('Lost weekly lane claim')
        for (const session of controller.sessions.values()) {
          if (!(await session.laneClaim.heartbeat()) || !(await session.runClaim.heartbeat())) throw new Error('Lost titled run claim')
        }
        heartbeatAt = Date.now() + 30_000
      }
      await controller.tick()
      await delay(1000, undefined, { signal: abort.signal }).catch(error => { if (!abort.signal.aborted) throw error })
    }
    return 'Weekly scheduler stopped; running agents preserved.\n'
  } catch (error) {
    if (error instanceof StoppedEarly) return stoppedEarly
    if (!(error instanceof ReleaseRestart)) throw error
    restart = error
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    try { await controller?.close() } finally {
      try { await laneClaims?.release() } finally { await claims.release() }
    }
  }
  return abort.signal.aborted ? stoppedEarly : handOver(restart.runtime, { note: restart.note, firedAt: carried.firedAt })
}
