import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { herdrSession, readMetadata, replaceFile, runHerdr } from '@positronic/runtime'
import type { InstallConfig, Lane } from './install-config.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { jobDirectory, jobFiles, jobPrefix, jobUsesFolder, legacyJobLane } from './scheduler-files.js'
import type { SchedulerPlatform } from './scheduler-files.js'

export function runnerReady(config: InstallConfig, run: Command): boolean {
  try {
    const reply = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'get', namesFor(config.name).runPane)) as { result?: { agent?: { interactive_ready?: boolean; agent_status?: string } } }
    return reply.result?.agent?.interactive_ready === true && ['idle', 'done'].includes(reply.result.agent.agent_status ?? '')
  } catch { return false }
}

/**
 * Whether Positronic can start the jobs of these lanes (default: the lanes that are on). A weekly lane
 * starts its own run, so it needs no answering run pane; every other lane does. `reconcileJobs` holds
 * its jobs when this is false.
 */
export function jobsReady(config: InstallConfig, run: Command, lanes: readonly Lane[] = config.lanes.filter(lane => lane.on)): boolean {
  return lanes.every(lane => lane.weekly !== undefined) || runnerReady(config, run)
}

export const heldMessage = 'Lane jobs held; fix: start the run pane and wait for it to answer, then run positronic schedule.\n'

function unload(file: string, directory: string, platform: SchedulerPlatform, run: Command, uid: string): void {
  try {
    if (platform === 'darwin') {
      const target = `gui/${uid}/${file.replace(/\.plist$/, '')}`
      run('launchctl', ['print', target])
      run('launchctl', ['bootout', target])
    }
    else if (file.endsWith('.timer')) run('systemctl', ['--user', 'disable', '--now', file])
    else if (file.endsWith('.service')) run('systemctl', ['--user', 'stop', file])
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : String(error)
    if (!/No such|not loaded|not found|does not exist|Could not find/i.test(stderr)) throw error
  }
}

export class SchedulerCollisionError extends Error {}

export const collisionMessage = (files: readonly string[], folder: string, platform: SchedulerPlatform): string =>
  `Scheduler collision: legacy job ${files.join(', ')} is active for a lane in ${folder}; fix: stop and disable it (${platform === 'darwin' ? 'launchctl bootout' : 'systemctl --user disable --now'}), then repeat this command`

// A probe answers "no" only with the exit status its tool uses for an absent or stopped job.
// Any other failure, such as a missing tool or an unreachable user manager, propagates.
function probe(run: Command, program: string, args: string[], no: number[], yes: (stdout: string) => boolean = () => true): boolean {
  try { return yes(run(program, args)) } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' && no.includes(error.status)
      && !/Failed to connect to (?:user scope )?bus/i.test('stderr' in error ? String(error.stderr) : '')) return false
    throw error
  }
}

/** A restored dispatcher must actually be running; an enabled but inactive timer is not restored. */
export function legacyJobRunning(file: string, platform: SchedulerPlatform, run: Command, uid: string): boolean {
  if (platform === 'darwin') return probe(run, 'launchctl', ['print', `gui/${uid}/${file.replace(/\.plist$/, '')}`], [113])
  return probe(run, 'systemctl', ['--user', 'is-active', file], [3, 4])
}

export function legacyJobActive(file: string, platform: SchedulerPlatform, run: Command, uid: string): boolean {
  if (legacyJobRunning(file, platform, run, uid)) return true
  return platform === 'linux' && file.endsWith('.timer') && probe(run, 'systemctl', ['--user', 'is-enabled', file], [1, 4])
}

/** Labels `launchctl print-disabled gui/<uid>` marks disabled; older macOS prints `=> disabled`, newer `=> true`. */
export function disabledLabels(printed: string): readonly string[] {
  return printed.split('\n').flatMap(line => {
    const match = /^\s*"([^"]+)"\s*=>\s*(\S+)\s*$/.exec(line)
    return match?.[1] !== undefined && (match[2] === 'disabled' || match[2] === 'true') ? [match[1]] : []
  })
}

export type LaneJobState = 'disabled' | 'not loaded' | 'loaded'

// Disabled is asked first: a job disabled after it was loaded is still loaded, and will not fire again.
export function laneJobState(config: InstallConfig, lane: Lane, platform: SchedulerPlatform, run: Command, uid: string): LaneJobState {
  const label = `${jobPrefix(config)}${lane.name}`
  if (platform === 'darwin') {
    if (disabledLabels(run('launchctl', ['print-disabled', `gui/${uid}`])).includes(label)) return 'disabled'
    return probe(run, 'launchctl', ['print', `gui/${uid}/${label}`], [113]) ? 'loaded' : 'not loaded'
  }
  if (!probe(run, 'systemctl', ['--user', 'is-enabled', `${label}.timer`], [1, 4], stdout => stdout.trim() !== 'disabled')) return 'disabled'
  return probe(run, 'systemctl', ['--user', 'is-active', `${label}.timer`], [3, 4]) ? 'loaded' : 'not loaded'
}

/** The command that brings a lane job from this state to loaded. */
export function laneJobFix(config: InstallConfig, lane: Lane, platform: SchedulerPlatform, state: LaneJobState | undefined, uid: string): string {
  const label = `${jobPrefix(config)}${lane.name}`
  if (state === 'disabled' && platform === 'darwin') return `launchctl enable gui/${uid}/${label}, then positronic schedule --folder <folder> once the run pane answers`
  if (state === 'disabled') return `positronic schedule --folder <folder> once the run pane answers, or systemctl --user enable --now ${label}.timer`
  return 'start the run pane and wait for it to answer, then positronic schedule --folder <folder>'
}

// Legacy `dev.assistant-core.<runner>.<lane>` jobs that would dispatch the same lane in the same folder.
// Staging asks the same question about every lane, because cutover will turn each one on.
export function activeLegacyCollisions(config: InstallConfig, existingFiles: string[], contentsByFile: Map<string, string>, platform: SchedulerPlatform, run: Command, uid: string, laneFilter: (lane: InstallConfig['lanes'][number]) => boolean = lane => lane.on): string[] {
  const lanes = new Set(config.lanes.filter(laneFilter).map(lane => lane.name))
  return existingFiles.filter(file => {
    const lane = legacyJobLane(file)
    if (lane === undefined || !lanes.has(lane)) return false
    const paired = file.endsWith('.timer') ? contentsByFile.get(file.replace(/\.timer$/, '.service')) ?? '' : ''
    return (jobUsesFolder(contentsByFile.get(file) ?? '', config.folder) || jobUsesFolder(paired, config.folder)) && legacyJobActive(file, platform, run, uid)
  })
}

/** The legacy job files that `positronic lane on` stopped, so a failed handover can put them back. */
export type LegacyFence = { readonly directory: string; readonly platform: SchedulerPlatform; readonly uid: string; readonly files: readonly string[] }

async function legacyState(directory: string): Promise<{ names: string[]; contents: Map<string, string> }> {
  const names = (await readdir(directory).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })).filter(file => /\.(plist|timer|service)$/.test(file))
  return { names, contents: new Map(await Promise.all(names.map(async file => [file, await readMetadata([directory], join(directory, file)) ?? ''] as const))) }
}

/** Start again the legacy jobs a fence stopped. Returns the jobs that would not start; none means all are back. */
export function restoreLegacy(fence: LegacyFence, run: Command): string[] {
  const failed: string[] = []
  for (const file of fence.files.filter(name => /\.(plist|timer)$/.test(name))) {
    try {
      if (fence.platform === 'darwin') run('launchctl', ['bootstrap', `gui/${fence.uid}`, join(fence.directory, file)])
      else run('systemctl', ['--user', 'enable', '--now', file])
    } catch { failed.push(file) }
  }
  return failed
}

/** The file names Positronic writes for a lane's job. */
export const laneJobNames = (config: InstallConfig, lane: Lane, platform: SchedulerPlatform): string[] => {
  const label = `${jobPrefix(config)}${lane.name}`
  return platform === 'darwin' ? [`${label}.plist`] : [`${label}.timer`, `${label}.service`]
}

/**
 * A lane's own job files that are on disk and that Positronic did not write: the old engine named its
 * units the way Positronic does (`dev.positronic.<instance>.night.timer`), so by name alone they look
 * like Positronic's. They are the lane's legacy job.
 */
export function sameNamedLegacyJobs(config: InstallConfig, lane: Lane, platform: SchedulerPlatform, contents: ReadonlyMap<string, string>): string[] {
  return laneJobNames(config, lane, platform).filter(file => contents.has(file) && !positronicLaneJob(file, contents.get(file) ?? ''))
}

/** Find exactly the jobs a caller needs to journal before fencing this lane. */
export async function planLegacyFence(config: InstallConfig, lane: Lane, directory: string, platform: SchedulerPlatform, run: Command, uid: string, ready: boolean): Promise<LegacyFence> {
  const ours = (candidate: Lane): boolean => candidate.name === lane.name
  const before = await legacyState(directory)
  // A same-named unit counts whether or not it is running: writing Positronic's job replaces it either way.
  const active = [...activeLegacyCollisions(config, before.names, before.contents, platform, run, uid, ours), ...sameNamedLegacyJobs(config, lane, platform, before.contents)]
  const paired = active.filter(file => file.endsWith('.timer')).map(file => file.replace(/\.timer$/, '.service'))
  const files = [...new Set([...active, ...paired.filter(file => before.contents.has(file))])]
  // Positronic would write its job but not start it, so stopping the legacy job now leaves no dispatcher.
  if (active.length && !ready) throw new Error(`Run pane has not answered; legacy job ${active.join(', ')} left running so lane ${lane.name} keeps its dispatcher and nothing was changed; fix: start the run pane and wait for it to answer, then repeat this command`)
  return { directory, platform, uid, files }
}

/** Stop the journaled jobs and verify the lane is fenced before enabling Positronic. */
export async function fenceLegacy(config: InstallConfig, lane: Lane, fence: LegacyFence, run: Command): Promise<void> {
  const { directory, platform, uid, files } = fence
  for (const file of files) unload(file, directory, platform, run, uid)
  const after = await legacyState(directory)
  const journaled = files.filter(file => legacyJobActive(file, platform, run, uid))
  const collisions = activeLegacyCollisions(config, after.names, after.contents, platform, run, uid, candidate => candidate.name === lane.name)
  const still = [...new Set([...journaled, ...collisions])]
  if (still.length) throw new SchedulerCollisionError(collisionMessage(still, config.folder, platform))
}

async function filePresent(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/** Unload and delete Positronic's unit files for one lane, returning any file that remains on disk. */
export async function removeLaneJobs(files: readonly string[], directory: string, platform: SchedulerPlatform, run: Command, uid: string): Promise<string[]> {
  for (const file of files) {
    const path = join(directory, file)
    if (await filePresent(path) || legacyJobActive(file, platform, run, uid)) {
      unload(file, directory, platform, run, uid)
      await rm(path, { force: true })
    }
  }
  const remaining: string[] = []
  for (const file of files) if (await filePresent(join(directory, file))) remaining.push(file)
  return remaining
}

/**
 * Whether `jobFiles` wrote this unit: a systemd unit whose description starts `Positronic `, or a plist
 * that runs the Positronic CLI for a lane (`wake` from older releases, `schedule run` now).
 */
export function positronicLaneJob(file: string, contents: string): boolean {
  if (file.endsWith('.plist')) {
    return contents.includes('<string>--lane</string>') &&
      (contents.includes('<string>wake</string>') || contents.includes('<string>schedule</string><string>run</string>'))
  }
  return /^Description=Positronic /m.test(contents)
}

export async function reconcileJobs(config: InstallConfig, home: string, platform: SchedulerPlatform, node: string, cli: string, run: Command = command, uid = String(process.getuid?.() ?? 0), path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'): Promise<string> {
  const directory = jobDirectory(home, platform)
  await mkdir(directory, { recursive: true })
  const files = Object.assign({}, ...config.lanes.filter(lane => lane.on).map(lane => jobFiles(config, lane, node, cli, platform, path))) as Record<string, string>
  const ready = jobsReady(config, run)
  const existingFiles = (await readdir(directory)).filter(file => /\.(plist|timer|service)$/.test(file))
  const contentsByFile = new Map(await Promise.all(existingFiles.map(async file => [file, await readMetadata([directory], join(directory, file)) ?? ''] as const)))
  const collisions = activeLegacyCollisions(config, existingFiles, contentsByFile, platform, run, uid)
  if (collisions.length) throw new SchedulerCollisionError(collisionMessage(collisions, config.folder, platform))
  // Never write over a unit Positronic did not write: `lane on` hands it over and keeps a copy for rollback.
  const foreign = Object.keys(files).filter(file => contentsByFile.has(file) && !positronicLaneJob(file, contentsByFile.get(file) ?? ''))
  if (foreign.length) throw new SchedulerCollisionError(`Scheduler collision: ${foreign.join(', ')} in ${directory} was not written by Positronic, and Positronic's job has its name; nothing was changed; fix: hand the lane over with positronic lane on <lane> --folder ${config.folder}, which stops it and keeps a copy for rollback`)
  for (const file of existingFiles) {
    const path = join(directory, file)
    const contents = contentsByFile.get(file) ?? ''
    const serviceContents = file.endsWith('.timer')
      ? contentsByFile.get(file.replace(/\.timer$/, '.service')) ?? ''
      : ''
    // A legacy job is never Positronic's to stop or delete here: `lane on` fences the legacy job of its own lane,
    // and a failed handover must be able to start that job again, so its files stay.
    if (legacyJobLane(file) !== undefined) continue
    const belongsToInstance = file.startsWith(jobPrefix(config)) || jobUsesFolder(contents, config.folder) || jobUsesFolder(serviceContents, config.folder)
    // An adopted instance may keep jobs of its own under the same prefix (nova's refresh, sweep and broker
    // units are `dev.positronic.nova.*`). Only a lane job Positronic wrote is Positronic's to stop or delete.
    if (!belongsToInstance || !positronicLaneJob(file, contents)) continue
    // Also disable still-named jobs if the runner has ceased answering.
    if (!(file in files) || !ready) unload(file, directory, platform, run, uid)
    if (!(file in files)) await rm(path, { force: true })
  }
  for (const [file, body] of Object.entries(files)) await replaceFile(join(directory, file), body)
  if (platform === 'linux') run('systemctl', ['--user', 'daemon-reload'])
  if (!Object.keys(files).length) return 'No lane jobs.\n'
  if (!ready) return heldMessage
  if (platform === 'linux') run('loginctl', ['enable-linger'])
  for (const file of Object.keys(files)) {
    if (platform === 'darwin') {
      unload(file, directory, platform, run, uid)
      run('launchctl', ['bootstrap', `gui/${uid}`, join(directory, file)])
    } else if (file.endsWith('.timer')) run('systemctl', ['--user', 'enable', '--now', file])
  }
  return 'Lane jobs loaded.\n'
}

/**
 * Point this instance's lane job files at the release in `cli`, and touch nothing else. A scheduled
 * run calls it from inside the job it would change, so it must never unload, stop or disable a job:
 * `launchctl bootout` and `systemctl stop` would kill the caller, and no later night would fire.
 * launchd keeps the definition it loaded until the next login, so a fire that starts on an older
 * release hands over to the instance's pinned one (`pinnedRuntime` in `scheduled-release.ts`).
 */
export async function repointJobs(config: InstallConfig, home: string, platform: SchedulerPlatform, cli: string, run: Command = command): Promise<void> {
  const root = /^(.*\/positronic\/[^/]+\/releases\/)[^/]+\/bin\/positronic\.mjs$/.exec(cli)
  if (root === null) throw new Error(`Not an installed release: ${cli}`)
  const releases = root[1]!.slice(root[1]!.lastIndexOf('/positronic/'))
  const installed = new RegExp(`(${releases.replaceAll('.', '\\.')})[0-9A-Za-z.-]+(?=/bin)`, 'g')
  const version = cli.slice(root[1]!.length).split('/')[0]!
  const directory = jobDirectory(home, platform)
  let changed = false
  for (const file of config.lanes.filter(lane => lane.on).flatMap(lane => laneJobNames(config, lane, platform))) {
    const text = await readMetadata([directory], join(directory, file))
    if (text === null || !positronicLaneJob(file, text)) continue
    const next = text.replace(installed, (_match, prefix: string) => `${prefix}${version}`)
    if (next === text) continue
    await replaceFile(join(directory, file), next)
    changed = true
  }
  if (changed && platform === 'linux') run('systemctl', ['--user', 'daemon-reload'])
}
