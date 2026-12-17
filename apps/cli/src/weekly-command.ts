import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { weeklyTemplateFile } from '../../../packages/runtime/src/weekly-files.js'
import { readConfig } from './install-config.js'
import { stateDir } from './control.js'
import { machineLocks, defaultLocksRoot } from '../../../packages/locks/src/index.js'
import { claimRun } from '../../daemon/src/claim.js'
import { WeeklyController, WeeklyReleaseRestart } from '../../daemon/src/weekly.js'
import { herdrChatReportBack, reportRunToChat } from '../../daemon/src/report-back.js'
import { windowedRun } from './windowed-run.js'
import { spawn } from 'node:child_process'
import { updateBeforeScheduledRun } from './scheduled-release.js'
import { laneWindow } from './lane-window.js'

/** SIGINT or SIGTERM ends a windowed run's loop; its agents keep running in their panes. */
function stopSignal(): AbortSignal {
  const abort = new AbortController()
  process.once('SIGINT', () => abort.abort())
  process.once('SIGTERM', () => abort.abort())
  return abort.signal
}

async function restartOn(runtime: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [runtime, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(signal ? `Updated scheduler stopped by ${signal}` : `Updated scheduler exited ${code}`)))
  })
}

/** Real scheduler entry: persisted state, wall clock, one-second polling, no inference at the desk. */
export async function weeklyCommand(args: readonly string[]): Promise<string> {
  if (args[0] === 'check' && args.length === 2) {
    const template = await weeklyTemplateFile.read(args[1]!)
    if (template === null) throw new Error('Missing weekly template')
    return `Weekly template valid: ${template.runs.length} runs; ${template.workTypes.join(', ')}.\n`
  }
  const folderIndex = args.indexOf('--folder'), laneIndex = args.indexOf('--lane')
  const early = args.includes('--early'), fresh = args.includes('--fresh')
  if (args[0] !== 'run' || args.length !== 5 + (early ? 1 : 0) + (fresh ? 1 : 0) || folderIndex < 0 || laneIndex < 0) throw new Error('usage: positronic schedule check <template> | schedule run --folder <folder> --lane <lane> [--early] [--fresh]')
  const config = await readConfig(args[folderIndex + 1]!)
  const lane = config.lanes.find(lane => lane.name === args[laneIndex + 1] && lane.on)
  if (lane === undefined) throw new Error('Name an enabled lane')
  if (lane.weekly === undefined) {
    const now = new Date()
    const window = laneWindow(lane, config.lanes, now)
    if (now.getTime() >= window.end.getTime() ? !early : !window.run) return windowedRun(config, lane, { early, fresh, signal: stopSignal() })
    const refreshed = await updateBeforeScheduledRun(config.folder)
    if (refreshed.note) process.env['POSITRONIC_SCHEDULE_RELEASE_NOTE'] = refreshed.note.slice(0, 800)
    if (refreshed.runtime && refreshed.runtime !== process.argv[1]) {
      await restartOn(refreshed.runtime)
      return ''
    }
    return windowedRun(config, lane, { early, fresh, signal: stopSignal() })
  }
  if (early || fresh) throw new Error(`${early ? '--early' : '--fresh'} applies to a lane with a window, not a weekly lane`)
  const template = await weeklyTemplateFile.read(lane.weekly.template)
  if (template === null) throw new Error('Missing weekly template')
  const home = process.env.HOME ?? homedir()
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(process.env, home) })
  // A machine claim also prevents two weekly controllers from independently granting five seats.
  const claims = await claimRun(locks, 'weekly-scheduler', 'machine', `${config.name}-${lane.name}`)
  let laneClaims: Awaited<ReturnType<typeof claimRun>> | undefined
  let controller: WeeklyController | undefined
  let restartRuntime: string | undefined
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    laneClaims = await claimRun(locks, config.name, lane.name, `weekly-controller-${lane.name}`)
    const report = herdrChatReportBack(config)
    controller = await WeeklyController.open({ config, lane: lane.name, template, queue: lane.weekly.queue,
      directory: join(stateDir(config.name, process.env), 'schedule', lane.name), env: process.env,
      dependencies: { notify: async body => {
        if (!await reportRunToChat({ origin: 'run', status: 'blocked', instance: config.name, body, resolver: report.resolver, deliver: report.deliver })) throw new Error('Could not deliver scheduler alert')
      }, beforeRun: async () => {
        const result = await updateBeforeScheduledRun(config.folder)
        if (result.note) process.env['POSITRONIC_SCHEDULE_RELEASE_NOTE'] = result.note.slice(0, 800)
        return result.runtime === process.argv[1] ? undefined : result.runtime
      } },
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
    if (!(error instanceof WeeklyReleaseRestart)) throw error
    restartRuntime = error.runtime
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    try { await controller?.close() } finally {
      try { await laneClaims?.release() } finally { await claims.release() }
    }
  }
  if (restartRuntime) await restartOn(restartRuntime)
  return ''
}
