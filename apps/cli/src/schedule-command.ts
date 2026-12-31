import { exitCode } from '../../daemon/src/exit-code.js'
import { homedir } from 'node:os'
import { readdir } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { defaultLocksRoot, holderIsDead, machineLocks, systemProbe } from '@positronic/locks'
import { herdrSession, readMetadata, readText, runHerdr, wakeReminders } from '@positronic/runtime'
import { readConfig, writeConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { stableNode } from './stable-node.js'
import { SchedulerCollisionError, fenceLegacy, heldMessage, jobsReady, legacyJobActive, legacyJobRunning, planLegacyFence, positronicLaneJob, reconcileJobs, removeLaneJobs, restoreLegacy, runnerReady } from './scheduler.js'
import type { LegacyFence } from './scheduler.js'
import { laneWindow } from './lane-window.js'
import { command } from './command.js'
import type { Command } from './command.js'
import { releaseRoot } from './install-release.js'
import { repairCommand, shellQuote } from './repair-command.js'
import { installedRuntime } from './installed-runtime.js'
import { liveLaneHolder, stateDir } from './control.js'
import { writeCapabilities } from './capabilities.js'
import { preamble } from './preamble.js'
import { refuseIfFenced } from './cutover-marker.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { freeDiskBytes, runWithDiskGate } from './machine-guards.js'
import { formatReport, handoverNeedsRecovery, legacyCopy, putBackLegacy, readHandover, recordHandover, requireMatchedStage, setAsideLegacy, stageSchedule } from './schedule-stage.js'
import { hostZone } from './schedule-parse.js'
import { jobDirectory, jobPrefix } from './scheduler-files.js'
import type { SchedulerPlatform } from './scheduler-files.js'
import { jobRuntime } from './schedule-parse.js'
import { readModelOfLog } from '../../../packages/deciding/src/read-model.js'
import { weeklyStateFile } from '../../../packages/runtime/src/weekly-files.js'
import { runLogEnded } from './active-run.js'
import { laneClaimResource, runClaimIsLive, runClaimResource } from '../../daemon/src/claim.js'

function toolDirectories(home: string, env: NodeJS.ProcessEnv): string[] {
  const data = env.XDG_DATA_HOME
  const fallback = data !== undefined && isAbsolute(data) ? join(data, 'pnpm') :
    process.platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm')
  const configured = env.PNPM_HOME
  const pnpm = configured !== undefined && isAbsolute(configured) ? configured : fallback
  return [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(pnpm, 'bin'), pnpm]
}

async function jobInputs(config: InstallConfig, home: string, packaged: string, everyLane: boolean): Promise<{ node: string; cli: string; path: string }> {
  const cli = everyLane || config.lanes.some(lane => lane.on) ? config.runtime ?? await installedRuntime(packaged, home, config.name) : join(packaged, 'bin/positronic.mjs')
  const node = await stableNode(process.execPath, process.env)
  const path = [dirname(node), dirname(cli), ...toolDirectories(home, process.env), process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'].join(delimiter)
  return { node, cli, path }
}

export async function schedule(config: InstallConfig, home = homedir(), run: Command = command, packaged = releaseRoot()): Promise<string> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Scheduler supports macOS and Linux')
  const { node, cli, path } = await jobInputs(config, home, packaged, false)
  return reconcileJobs(config, home, process.platform, node, cli, run, undefined, path)
}

/**
 * `positronic schedule stage`: write every lane's job disabled, then compare it with the legacy
 * job. Any difference exits 1. Nothing is loaded, enabled or started; only the read-only
 * state probes of the legacy-job fence run.
 */
export async function scheduleStage(config: InstallConfig, schedulerDirectory?: string, home = homedir(), run: Command = command, packaged = releaseRoot(), now = new Date(), json = false): Promise<{ code: number; stdout: string; stderr: string }> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Scheduler supports macOS and Linux')
  const { node, cli, path } = await jobInputs(config, home, packaged, true)
  const report = await stageSchedule({ config, directory: schedulerDirectory ?? jobDirectory(home, process.platform), platform: process.platform, node, cli, path, run, uid: String(process.getuid?.() ?? 0), now, zone: hostZone() })
  const stdout = json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report, config)
  if (!report.differences.length) return { code: 0, stdout, stderr: '' }
  const directoryArg = schedulerDirectory === undefined ? '' : ` --scheduler-dir ${shellQuote(schedulerDirectory)}`
  const repeat = `${repairCommand(config, 'schedule stage')}${directoryArg}${json ? ' --json' : ''}`
  return { code: 1, stdout, stderr: `Schedule mismatch: ${report.differences.length} difference(s) between the legacy and staged jobs; do not enable a lane. Fix the legacy or Positronic lane, then repeat ${repeat}\n` }
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
type Lane = InstallConfig['lanes'][number]
const schedulerPlatform = (): SchedulerPlatform => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Scheduler supports macOS and Linux')
  return process.platform
}
const schedulerUid = (): string => String(process.getuid?.() ?? 0)
const laneJobs = (config: InstallConfig, lane: Lane, platform: SchedulerPlatform): string[] => {
  const label = `${jobPrefix(config)}${lane.name}`
  return platform === 'darwin' ? [`${label}.plist`] : [`${label}.timer`, `${label}.service`]
}
const rollbackHelp = (config: InstallConfig, lane: Lane): string => repairCommand(config, `lane rollback ${lane.name}`)

async function requireCurrentLaneReleases(config: InstallConfig, directory: string): Promise<void> {
  const files = await readdir(directory).catch(() => [] as string[])
  const extensions = process.platform === 'darwin' ? ['plist'] : ['service']
  for (const file of files.filter(name => name.startsWith(jobPrefix(config)) && extensions.some(extension => name.endsWith(`.${extension}`)))) {
    const text = await readMetadata([directory], join(directory, file)) ?? ''
    if (!positronicLaneJob(file, text)) continue
    const actual = jobRuntime(file, text)
    if (actual === undefined || config.runtime === undefined || resolve(actual) !== resolve(config.runtime)) {
      const lane = config.lanes.find(candidate => file.startsWith(`${jobPrefix(config)}${candidate.name}.`))
      throw new Error(`${file} runs release ${actual ?? '(unknown)'}, but config runtime is ${config.runtime ?? '(unset)'}; fix: run ${repairCommand(config, 'upgrade')} --apply${lane ? `, then repeat ${repairCommand(config, `lane on ${lane.name}`)}` : ''}`)
    }
  }
}

async function withSchedulerLock<T>(home: string, operation: () => Promise<T>): Promise<T> {
  const locks = machineLocks({ instance: 'positronic-scheduler', root: defaultLocksRoot(process.env, home) })
  const acquired = await locks.acquire({ kind: 'resource', resource: 'scheduler' }, { wait: 45_000 })
  if (acquired.kind === 'busy') throw new Error('Another scheduler command is still running. Try again after it exits.')
  try { return await operation() } finally { await acquired.lock.release() }
}

async function requireSettledHandovers(config: InstallConfig, directory: string, except?: Lane): Promise<void> {
  for (const lane of config.lanes) {
    if (lane === except) continue
    const record = await readHandover(directory, config, lane, true)
    if (record !== null && handoverNeedsRecovery(record.state)) {
      throw new Error(`Lane ${lane.name} has an unfinished handover. Run ${rollbackHelp(config, lane)} before scheduling.`)
    }
  }
}

export async function scheduleForFolder(folder: string): Promise<string> {
  const home = homedir()
  return withSchedulerLock(home, async () => {
    const config = await readConfig(folder)
    await requireSettledHandovers(config, jobDirectory(home, schedulerPlatform()))
    return schedule(config, home)
  })
}

async function persistLaneOff(config: InstallConfig, lane: Lane): Promise<void> {
  lane.on = false
  let fault = ''
  try { await writeConfig(config) } catch (error) { fault = ` (${message(error)})` }
  const persisted = await readConfig(config.folder)
  if (persisted.lanes.find(candidate => candidate.name === lane.name)?.on !== false) {
    throw new Error(`Could not verify that lane ${lane.name} is saved off${fault}`)
  }
}

async function refreshLaneCapabilities(config: InstallConfig, home: string): Promise<string> {
  try { await writeCapabilities(config, home, process.env); return '' } catch (error) {
    return ` Could not refresh capabilities (${message(error)}).`
  }
}

/** Both automatic recovery and an explicit rollback must verify the same safety boundary. */
async function restoreHandover(config: InstallConfig, lane: Lane, fence: LegacyFence, run: Command, end: 'restored' | 'rolled-back') {
  const { directory, platform, uid, files: legacy } = fence
  const ours = laneJobs(config, lane, platform)
  // A legacy unit with the name of Positronic's job lives as a kept copy once handed over.
  const sameNamed = legacy.filter(file => ours.includes(file))
  const foreignOnDisk = async (file: string): Promise<boolean> => {
    const text = await readMetadata([directory], join(directory, file))
    return text !== null && !positronicLaneJob(file, text)
  }
  const present = async (file: string): Promise<boolean> => sameNamed.includes(file)
    ? await readMetadata([directory], legacyCopy(directory, lane, file)) !== null || await foreignOnDisk(file)
    : await readMetadata([directory], join(directory, file)) !== null
  const missing = (await Promise.all(legacy.map(async file => await present(file) ? [] : [file]))).flat()
  if (missing.length) throw new Error(`Rollback refused: legacy job ${missing.join(', ')} is gone from ${directory}, so a rollback would leave lane ${lane.name} with no dispatcher. Nothing was changed; fix: restore the file from the adoption backup, then repeat this command`)
  if (end === 'rolled-back') await recordHandover(directory, config, lane, 'rolling-back', legacy, new Date())
  // A handover cut short may have left a same-named legacy unit in place; keep it before Positronic's names are removed.
  await setAsideLegacy(directory, lane, (await Promise.all(sameNamed.map(async file => await foreignOnDisk(file) ? [file] : []))).flat())
  const home = homedir()
  const retry = `fix: correct the scheduler or config problem, then run ${rollbackHelp(config, lane)}`
  let reconciled = ''
  let schedulerFault = ''
  try {
    await persistLaneOff(config, lane)
    try { reconciled = await schedule(config, home, run) } catch (error) {
      schedulerFault = ` Scheduler reconciliation reported: ${message(error)}.`
    }
    const remaining = await removeLaneJobs(ours, directory, platform, run, uid)
    if (remaining.length) throw new Error(`Positronic job file ${remaining.join(', ')} is still in ${directory}`)
    const running = ours.filter(file => legacyJobActive(file, platform, run, uid))
    if (running.length) throw new Error(`Positronic job ${running.join(', ')} is still active after it was removed`)
  } catch (error) {
    throw new Error(`Positronic job for lane ${lane.name} could not be removed or verified off (${message(error)}); legacy job ${legacy.join(', ')} was not restarted; ${retry}.${schedulerFault}`, { cause: error })
  }
  const triggers = legacy.filter(file => /\.(plist|timer)$/.test(file))
  let idle: string[]
  try {
    const unkept = await putBackLegacy(directory, lane, sameNamed)
    if (unkept.length) throw new Error(`no kept copy of ${unkept.join(', ')}`)
    if (sameNamed.length && platform === 'linux') run('systemctl', ['--user', 'daemon-reload'])
    restoreLegacy(fence, run)
    // launchctl bootstrap can fail for an already loaded job. The probe decides.
    idle = triggers.filter(file => !legacyJobRunning(file, platform, run, uid))
  } catch (error) {
    await recordHandover(directory, config, lane, 'rollback-failed', legacy, new Date())
    throw new Error(`Could not verify the legacy trigger for lane ${lane.name} (${message(error)}); ${retry}`, { cause: error })
  }
  if (idle.length) {
    await recordHandover(directory, config, lane, 'rollback-failed', legacy, new Date())
    throw new Error(`Positronic job for lane ${lane.name} is off, but legacy job ${idle.join(', ')} did not start, so no dispatcher runs lane ${lane.name}; fix: start it (${platform === 'darwin' ? `launchctl bootstrap gui/${uid} <file>` : 'systemctl --user enable --now <timer>'}), or repeat this command`)
  }
  await recordHandover(directory, config, lane, end, legacy, new Date())
  const warnings = schedulerFault + await refreshLaneCapabilities(config, home)
  return { ours, triggers, held: reconciled.startsWith('Lane jobs held'), warnings }
}

/**
 * `positronic lane rollback <lane>`: hand a lane back to the legacy jobs that `lane on` stopped.
 * Positronic's job goes first, and the service manager must report it inactive before any legacy
 * job starts, so the two dispatchers never run together. It refuses, changing nothing, unless the
 * handover record names legacy job files that are still on disk. It can be repeated.
 */
async function rollBackLane(config: InstallConfig, lane: Lane, run: Command): Promise<string> {
  const platform = schedulerPlatform()
  const directory = jobDirectory(homedir(), platform)
  const { legacy } = await readHandover(directory, config, lane)
  const result = await restoreHandover(config, lane, { directory, platform, uid: schedulerUid(), files: legacy }, run, 'rolled-back')
  const done = `Lane ${lane.name} rolled back: Positronic job ${result.ours.join(', ')} removed and reported inactive; legacy job ${result.triggers.join(', ')} active again. The lane is off in Positronic.${result.warnings}`
  // With the run pane silent, `schedule` stopped the Positronic jobs of every other lane that is on. Those
  // lanes were handed over too, so no dispatcher runs them. The rollback itself is finished; say so and fail.
  if (result.held) throw new Error(`${done} But the run pane has not answered, so the Positronic jobs of the other lanes that are on were stopped and no dispatcher runs them (${config.lanes.filter(other => other.on).map(other => other.name).join(', ')}); ${heldMessage(config).trim()}`)
  if (result.warnings) throw new Error(done)
  return `${done}\n`
}

export async function laneCommand(folder: string, action: string, name: string, run: Command = command, force = false): Promise<string> {
  const home = homedir()
  return withSchedulerLock(home, async () => {
    const config = await readConfig(folder)
    const lane = config.lanes.find(lane => lane.name === name)
    if (!lane || !['on', 'off', 'rollback'].includes(action)) throw new Error('Name a configured lane and choose on, off or rollback')
    if (action === 'rollback') return rollBackLane(config, lane, run)
    if (action === 'off' && !force) await requireLaneIdle(config, lane, home)
    const platform = schedulerPlatform()
    const directory = jobDirectory(home, platform)
    if (action === 'on') await requireCurrentLaneReleases(config, directory)
    await requireSettledHandovers(config, directory, lane)
    const previous = await readHandover(directory, config, lane, true)
    if (previous !== null && handoverNeedsRecovery(previous.state)) {
      const fence = { directory, platform, uid: schedulerUid(), files: previous.legacy }
      const restored = await recoverHandover(config, lane, fence, run)
      throw new Error(`Recovered interrupted handover. ${restored} Repeat ${repairCommand(config, `lane ${action} ${name}`)}`)
    }
    if (action === 'off') return changeLane(config, lane, false, home, run)
    const { node, cli, path } = await jobInputs(config, home, releaseRoot(), true)
    await requireMatchedStage(config, lane, directory, platform, node, cli, path)
    const ready = jobsReady(config, run, [...config.lanes.filter(other => other.on), lane])
    const fence = await planLegacyFence(config, lane, directory, platform, run, schedulerUid(), ready)
    if (fence.files.some(file => /\.(plist|timer)$/.test(file))) return handOverLane(config, lane, fence, home, run)
    if (fence.files.length > 0) await fenceLegacy(config, lane, fence, run)
    return changeLane(config, lane, true, home, run)
  })
}

async function requireLaneIdle(config: InstallConfig, lane: Lane, home: string): Promise<void> {
  const live = await liveLaneHolder(config.name, lane.name, null, process.env)
  if (live !== null) throw new Error(`Cannot turn off lane ${lane.name} while run ${live} is live. Wait for it to end or use --force.`)
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(process.env, home) })
  const holders = await locks.holders({ kind: 'resource', resource: laneClaimResource(config.name, lane.name) })
  const holder = holders.find(candidate => !holderIsDead(candidate, systemProbe))
  const state = stateDir(config.name, process.env, home)
  const sameHolder = async (run: string): Promise<boolean> => {
    if (holder === undefined) return false
    const claims = await locks.holders({ kind: 'resource', resource: runClaimResource(config.name, run) })
    return claims.some(candidate => candidate.pid === holder.pid && candidate.started === holder.started)
  }
  // A weekly controller also holds the lane between occurrences.
  let holderAccountedFor = lane.weekly !== undefined && await sameHolder(`weekly-controller-${lane.name}`)
  if (lane.weekly !== undefined) {
    const weekly = await weeklyStateFile.read(join(state, 'schedule', lane.name, 'state.json'))
    for (const scheduled of weekly?.runs ?? []) {
      if (scheduled.closed || scheduled.ended) continue
      const run = `weekly-${lane.name}-${scheduled.occurrence.key}`
      if (await runClaimIsLive(locks, config.name, run)) {
        throw new Error(`Cannot turn off lane ${lane.name} while run ${run} is live. Wait for it to end or use --force.`)
      }
    }
  }

  const runs = join(state, 'runs')
  for (const entry of await readdir(runs, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue
    const text = await readText(join(runs, entry.name, 'log.jsonl'))
    if (text === null) continue
    const { run } = readModelOfLog(text.split('\n'), null)
    if (run.lane !== lane.name) continue
    if (runLogEnded(text)) {
      if (!holderAccountedFor) holderAccountedFor = await sameHolder(entry.name)
    } else if (run.phase === 'settling') {
      throw new Error(`Lane ${lane.name} has run ${entry.name} in settling; let it finish or use --force to turn the lane off`)
    }
  }
  if (holder !== undefined && !holderAccountedFor) {
    throw new Error(`Cannot turn off lane ${lane.name} while a live daemon (pid ${holder.pid}) holds its claim. Wait for it to end or use --force.`)
  }
}

async function changeLane(config: InstallConfig, lane: Lane, on: boolean, home: string, run: Command): Promise<string> {
  const previous = lane.on
  lane.on = on
  await writeConfig(config)
  await writeCapabilities(config, home, process.env)
  try {
    return await schedule(config, home, run)
  } catch (error) {
    if (on && error instanceof SchedulerCollisionError) {
      lane.on = previous
      await writeConfig(config)
      await writeCapabilities(config, home, process.env)
    }
    throw error
  }
}

async function recoverHandover(config: InstallConfig, lane: Lane, fence: LegacyFence, run: Command): Promise<string> {
  const result = await restoreHandover(config, lane, fence, run, 'restored')
  const others = result.held ? `; other lanes' jobs are held, so no dispatcher runs them: ${heldMessage(config).trim()}` : ''
  return `Legacy job restored: ${result.triggers.join(', ')}.${result.warnings}${others}`
}

async function handOverLane(config: InstallConfig, lane: Lane, fence: LegacyFence, home: string, run: Command): Promise<string> {
  const { directory, files, platform, uid } = fence
  await recordHandover(directory, config, lane, 'fencing', files, new Date())
  try {
    await fenceLegacy(config, lane, fence, run)
    // Positronic's job takes the name of a same-named legacy unit, so that unit is kept for rollback first.
    await setAsideLegacy(directory, lane, files.filter(file => laneJobs(config, lane, platform).includes(file)))
    lane.on = true
    await writeConfig(config)
    await writeCapabilities(config, home, process.env)
    const done = await schedule(config, home, run)
    if (!done.startsWith('Lane jobs loaded') || !legacyJobRunning(laneJobs(config, lane, platform)[0]!, platform, run, uid)) {
      throw new Error(`Lane jobs held; fix: start the run pane and wait for it to answer, then repeat ${repairCommand(config, `lane on ${lane.name}`)}`)
    }
    await recordHandover(directory, config, lane, 'handed-over', files, new Date())
    return done
  } catch (error) {
    let recovery: string
    try { recovery = await recoverHandover(config, lane, fence, run) } catch (fault) { recovery = message(fault) }
    throw new Error(`${message(error)}; ${recovery}`, { cause: error })
  }
}

export async function wake(...args: Parameters<typeof wakeResult>): Promise<string> {
  return (await wakeResult(...args)).stdout
}

export async function wakeResult(
  folder: string,
  name: string,
  run: Command = command,
  now = new Date(),
  measureDisk = freeDiskBytes,
): Promise<{ code: number; stdout: string }> {
  const config = await readConfig(folder)
  await refuseIfFenced(config.name, process.env, homedir(), 'wake')
  const lane = config.lanes.find(value => value.name === name)
  if (!lane) throw new Error(`Unknown lane; fix: reconcile jobs with ${repairCommand(config, 'schedule')}`)
  if (lane.weekly !== undefined) throw new Error(`Weekly lanes use ${repairCommand(config, 'schedule run')} --lane ${lane.name}; reconcile old jobs with ${repairCommand(config, 'schedule')}`)
  if (!laneWindow(lane, config.lanes, now).run) return { code: exitCode.finished, stdout: 'Lane skipped: fewer than 2 hours remain or lane is off.\n' }
  if (!runnerReady(config, run)) throw new Error(`Run pane has not answered; fix: start the run pane, then ${repairCommand(config, 'schedule')}`)
  const reminders = await wakeReminders(config.folder, hostZone(), now.getTime())
  const result = await runWithDiskGate(config.folder, measureDisk, () => {
    runHerdr(
      run,
      herdrSession(config),
      'agent',
      'prompt',
      namesFor(config.name).runPane,
      `${preamble(config, undefined, 'run-pane')}Before each row that may create a large output, check free disk space. Below 1 GiB free, hold new rows and retry after space recovers. Run lane ${name} within its declared scope.${reminders === '' ? '' : `\n\n${reminders}`}`,
    )
    return `Lane ${name} delivered.\n`
  })
  if (result.kind === 'held') {
    return { code: exitCode.refused, stdout: `Lane ${name} held: ${result.freeBytes} bytes free; ${result.requiredBytes} required.\n` }
  }
  return { code: exitCode.finished, stdout: result.value }
}
