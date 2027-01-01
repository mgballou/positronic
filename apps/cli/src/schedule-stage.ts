import { createHash } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import type { Command } from './command.js'
import type { InstallConfig, Lane } from './install-config.js'
import { repairCommand, shellQuote } from './command.js'
import { activeLegacyCollisions, collisionMessage, laneJobNames, positronicLaneJob } from './scheduler.js'
import { jobFiles, jobUsesFolder, legacyJobLane } from './scheduler-files.js'
import type { SchedulerPlatform } from './scheduler-files.js'
import { describeRecurrence, nextDaily, parseJob } from './schedule-parse.js'
import type { JobSchedule } from './schedule-parse.js'

/** Staged jobs live here, below the scheduler directory. Neither launchd nor systemd reads subdirectories. */
export const STAGED_DIRECTORY = 'positronic-staged'
export const STAGED_MANIFEST = 'staged.json'

export type DifferenceField = 'recurrence' | 'timezone' | 'next-due' | 'routing' | 'legacy-state'
export type Difference = { readonly lane: string; readonly field: DifferenceField; readonly legacy: string; readonly staged: string }
export type LaneReport = { readonly lane: string; readonly staged: string; readonly legacy: readonly string[] }
export type StageReport = {
  readonly directory: string
  readonly enabled: false
  readonly files: Readonly<Record<string, string>>
  readonly lanes: readonly LaneReport[]
  /** Legacy jobs that are active now. Each one blocks `positronic lane on` until it is stopped. */
  readonly activeLegacy: readonly string[]
  readonly collision: string | undefined
  readonly differences: readonly Difference[]
}

export type StageInput = {
  readonly config: InstallConfig
  /** The scheduler directory: where legacy jobs are read, and where `positronic-staged/` goes. */
  readonly directory: string
  readonly platform: SchedulerPlatform
  readonly node: string
  readonly cli: string
  readonly path: string
  readonly run: Command
  readonly uid: string
  readonly now: Date
  readonly zone: string
}

const jobFile = /\.(plist|timer|service)$/
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const instant = (at: Date, zone: string): string => `${at.toISOString()} (${zone})`

type NextDue = { readonly at: Date } | { readonly why: string }

function nextDue(job: JobSchedule, zone: string, now: Date): NextDue {
  const times = job.recurrence.flatMap(item => item.kind === 'daily' ? [item.at] : [])
  if (times.length !== job.recurrence.length) return { why: 'not computable: the recurrence is not a daily time' }
  try { return { at: new Date(Math.min(...times.map(at => nextDaily(at, job.zone ?? zone, now).getTime()))) } }
  catch { return { why: `not computable: ${job.zone ?? zone} is not a time zone` } }
}

/** Every way the legacy job and the staged job differ for one lane. */
export function compareJobs(lane: string, legacy: JobSchedule, staged: JobSchedule, zone: string, now: Date): Difference[] {
  const found: Difference[] = []
  const add = (field: DifferenceField, was: string, will: string): void => { found.push({ lane, field, legacy: was, staged: will }) }
  const recurrence = (job: JobSchedule): string => job.recurrence.map(describeRecurrence).sort().join('; ')
  if (recurrence(legacy) !== recurrence(staged)) add('recurrence', recurrence(legacy), recurrence(staged))
  const zones = [legacy.zone ?? zone, staged.zone ?? zone]
  if (zones[0] !== zones[1]) add('timezone', `${zones[0]}${legacy.zone === undefined ? ' (host)' : ''}`, `${zones[1]}${staged.zone === undefined ? ' (host)' : ''}`)
  const was = nextDue(legacy, zone, now)
  const will = nextDue(staged, zone, now)
  if ('at' in was && 'at' in will) {
    if (was.at.getTime() !== will.at.getTime()) add('next-due', instant(was.at, legacy.zone ?? zone), instant(will.at, staged.zone ?? zone))
  } else add('next-due', 'at' in was ? instant(was.at, zone) : was.why, 'at' in will ? instant(will.at, zone) : will.why)
  if (legacy.argumentLane !== undefined && legacy.argumentLane !== lane) add('routing', `${legacy.file} runs lane ${legacy.argumentLane}`, `lane ${lane}`)
  return found
}

type LegacyJob = { readonly lane: string; readonly schedule: JobSchedule; readonly sameFolder: boolean }

/** Legacy trigger files in `directory`, each read with its paired service. */
async function legacyJobs(directory: string, files: readonly string[], contents: ReadonlyMap<string, string>, folder: string, sameNamed: ReadonlyMap<string, string> = new Map()): Promise<LegacyJob[]> {
  return files.filter(file => /\.(plist|timer)$/.test(file)).flatMap(file => {
    const lane = legacyJobLane(file) ?? sameNamed.get(file)
    if (lane === undefined) return []
    const paired = file.endsWith('.timer') ? contents.get(file.replace(/\.timer$/, '.service')) ?? '' : ''
    const text = contents.get(file) ?? ''
    return [{ lane, schedule: parseJob(file, text, paired), sameFolder: jobUsesFolder(text, folder) || jobUsesFolder(paired, folder) }]
  })
}

function compareLanes(input: StageInput, staged: ReadonlyMap<string, JobSchedule>, legacy: readonly LegacyJob[]): { lanes: LaneReport[]; differences: Difference[] } {
  const { config, zone, now } = input
  const lanes: LaneReport[] = []
  const differences: Difference[] = []
  for (const lane of config.lanes) {
    const stagedJob = staged.get(lane.name)!
    const ours = legacy.filter(job => job.lane === lane.name && job.sameFolder)
    lanes.push({ lane: lane.name, staged: stagedJob.file, legacy: ours.map(job => job.schedule.file) })
    if (!ours.length) {
      const elsewhere = legacy.filter(job => job.lane === lane.name).map(job => `${job.schedule.file} runs in ${job.schedule.folder ?? 'an unknown folder'}`)
      differences.push({ lane: lane.name, field: 'routing', legacy: elsewhere.length ? elsewhere.join('; ') : `no legacy job for lane ${lane.name} in ${config.folder}`, staged: stagedJob.file })
    }
    for (const job of ours) differences.push(...compareJobs(lane.name, job.schedule, stagedJob, zone, now))
  }
  for (const job of legacy.filter(item => item.sameFolder && !config.lanes.some(lane => lane.name === item.lane))) {
    differences.push({ lane: job.lane, field: 'routing', legacy: `${job.schedule.file} runs lane ${job.lane} in ${config.folder}`, staged: `no Positronic lane ${job.lane}` })
  }
  return { lanes, differences }
}

async function replaceStagedFiles(stagedDirectory: string, files: Readonly<Record<string, string>>): Promise<void> {
  await mkdir(stagedDirectory, { recursive: true })
  for (const file of await readdir(stagedDirectory)) if (jobFile.test(file) || file === STAGED_MANIFEST) await rm(join(stagedDirectory, file), { force: true })
  for (const [file, body] of Object.entries(files)) await replaceFile(join(stagedDirectory, file), body)
}

/**
 * The legacy job files in `directory`: the old engine's `dev.assistant-core.*` jobs, and units with the
 * name of a lane's Positronic job that Positronic did not write, which
 * `sameNamed` maps to their lane.
 */
async function readDirectory(directory: string, config: InstallConfig, platform: SchedulerPlatform): Promise<{ names: string[]; contents: Map<string, string>; sameNamed: Map<string, string> }> {
  const own = new Map(config.lanes.flatMap(lane => laneJobNames(config, lane, platform).map(file => [file, lane.name] as const)))
  const found = (await readdir(directory)).filter(file => jobFile.test(file) && (file.startsWith('dev.assistant-core.') || own.has(file))).sort()
  const contents = new Map(await Promise.all(found.map(async file => [file, await readMetadata([directory], join(directory, file)) ?? ''] as const)))
  const names = found.filter(file => !own.has(file) || !positronicLaneJob(file, contents.get(file) ?? ''))
  return { names, contents, sameNamed: new Map([...own].filter(([file]) => names.includes(file))) }
}

function legacyFingerprint(jobs: readonly LegacyJob[], contents: ReadonlyMap<string, string>, lane: string): string {
  return sha256(JSON.stringify(jobs.filter(job => job.sameFolder && job.lane === lane).map(({ schedule: { file } }) => [
    file,
    contents.get(file),
    file.endsWith('.timer') ? contents.get(file.replace(/\.timer$/, '.service')) : undefined,
  ])))
}

/**
 * Write every configured lane's job beside the scheduler directory, never loaded or enabled, then
 * compare each with the legacy job for the same lane and folder. The staged bytes are what
 * `positronic schedule` would write for the lane once it is on.
 */
export async function stageSchedule(input: StageInput): Promise<StageReport> {
  const { config, directory, platform, node, cli, path, run, uid } = input
  await mkdir(directory, { recursive: true })
  const staged = new Map<string, JobSchedule>()
  const files: Record<string, string> = {}
  for (const lane of config.lanes) {
    const jobs = jobFiles(config, lane, node, cli, platform, path)
    Object.assign(files, jobs)
    const trigger = Object.keys(jobs).find(file => /\.(plist|timer)$/.test(file))!
    staged.set(lane.name, parseJob(trigger, jobs[trigger]!, jobs[trigger.replace(/\.timer$/, '.service')] ?? ''))
  }
  const stagedDirectory = join(directory, STAGED_DIRECTORY)
  await replaceStagedFiles(stagedDirectory, files)
  const { names, contents, sameNamed } = await readDirectory(directory, config, platform)
  const legacy = await legacyJobs(directory, names, contents, config.folder, sameNamed)
  const { lanes, differences } = compareLanes(input, staged, legacy)
  const legacyFingerprints = Object.fromEntries(config.lanes.map(lane => [lane.name, legacyFingerprint(legacy, contents, lane.name)]))
  let activeLegacy: string[] = []
  try { activeLegacy = activeLegacyCollisions(config, names, contents, platform, run, uid, () => true) } catch (error) {
    differences.push({ lane: '*', field: 'legacy-state', legacy: `cannot tell whether legacy jobs are active: ${error instanceof Error ? error.message : String(error)}`, staged: 'unchecked' })
  }
  const hashes = Object.fromEntries(Object.entries(files).map(([file, body]) => [file, sha256(body)]))
  const report: StageReport = {
    directory: stagedDirectory, enabled: false, files: hashes, lanes, activeLegacy,
    collision: activeLegacy.length ? collisionMessage(activeLegacy, config.folder, platform) : undefined, differences,
  }
  await replaceFile(join(stagedDirectory, STAGED_MANIFEST), `${JSON.stringify({ instance: config.name, folder: config.folder, stagedAt: input.now.toISOString(), legacyFingerprints, ...report }, null, 2)}\n`)
  return report
}

export function formatReport(report: StageReport, config: Pick<InstallConfig, 'runtime' | 'folder'>): string {
  const lines = [`Staged ${Object.keys(report.files).length} job file(s) in ${report.directory}; none is loaded or enabled.`]
  for (const [file, hash] of Object.entries(report.files)) lines.push(`  ${file}  sha256 ${hash}`)
  for (const lane of report.lanes) lines.push(`Lane ${lane.lane}: ${lane.staged} against ${lane.legacy.length ? lane.legacy.join(', ') : 'no legacy job'}`)
  if (report.activeLegacy.length) {
    lines.push(`Legacy still active: ${report.activeLegacy.join(', ')}.`)
    for (const { lane, legacy } of report.lanes) {
      if (legacy.some(job => report.activeLegacy.includes(job))) {
        lines.push(`After the comparison matches, hand over ${lane} with ${repairCommand(config, `lane on ${shellQuote(lane)}`)}`)
      }
    }
  }
  if (!report.differences.length) lines.push('Comparison: matched. Recurrence, time zone, next due time and lane routing agree.')
  else {
    lines.push(`Comparison: ${report.differences.length} difference(s):`)
    for (const item of report.differences) lines.push(`  lane ${item.lane} ${item.field}: legacy ${item.legacy}; staged ${item.staged}`)
  }
  return `${lines.join('\n')}\n`
}

/** `positronic lane on` refuses with this when no matched, current stage covers the lane. */
export class StageRequiredError extends Error {}

type Manifest = { instance?: unknown; folder?: unknown; legacyFingerprints?: unknown; files?: unknown; differences?: unknown }

const triggerFile = (files: Readonly<Record<string, string>>): string | undefined => Object.keys(files).find(file => /\.(plist|timer)$/.test(file))

/**
 * When a legacy job runs the lane in this instance folder, refuse unless `positronic schedule stage` ran for this instance in the scheduler directory,
 * found no difference from the legacy jobs, and still describes this lane. A change to the
 * Positronic trigger or to the matching legacy job files invalidates that comparison.
 */
export async function requireMatchedStage(config: InstallConfig, lane: Lane, directory: string, platform: SchedulerPlatform, node: string, cli: string, path: string): Promise<void> {
  const stagedDirectory = join(directory, STAGED_DIRECTORY)
  // No legacy job runs this lane in this folder, so there is no dispatcher to hand over from.
  const { names, contents, sameNamed } = await readDirectory(directory, config, platform).catch((error: unknown) => {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error
    return { names: [] as string[], contents: new Map<string, string>(), sameNamed: new Map<string, string>() }
  })
  const legacy = await legacyJobs(directory, names, contents, config.folder, sameNamed)
  if (!legacy.some(job => job.lane === lane.name && job.sameFolder)) return
  const refuse = (reason: string): never => {
    throw new StageRequiredError(`Schedule stage required: ${reason}; fix: run ${repairCommand(config, 'schedule stage')}, resolve every difference until it prints "Comparison: matched", then repeat this command`)
  }
  const text = await readMetadata([directory], join(stagedDirectory, STAGED_MANIFEST))
  if (text === null) return refuse(`no staged schedule in ${stagedDirectory}`)
  let manifest: Manifest
  try { manifest = JSON.parse(text) as Manifest } catch { return refuse(`the staged schedule in ${stagedDirectory} is unreadable`) }
  if (manifest.instance !== config.name || manifest.folder !== config.folder) return refuse(`the staged schedule in ${stagedDirectory} belongs to another instance`)
  if (!Array.isArray(manifest.differences)) return refuse(`the staged schedule in ${stagedDirectory} is unreadable`)
  // A lane with no legacy job adds a routing difference of its own; it must not block another lane's handover.
  const relevant = manifest.differences.filter(item => item === null || typeof item !== 'object' || ['*', lane.name].includes((item as { lane?: unknown }).lane as string))
  if (relevant.length) return refuse(`the staged schedule has ${relevant.length} difference(s) against the legacy jobs`)
  const legacyFingerprints = manifest.legacyFingerprints
  if (legacyFingerprints === null || typeof legacyFingerprints !== 'object') return refuse('the staged schedule has no legacy job fingerprints')
  if ((legacyFingerprints as Record<string, unknown>)[lane.name] !== legacyFingerprint(legacy, contents, lane.name)) {
    return refuse(`legacy jobs for lane ${lane.name} changed after staging`)
  }
  const stagedFiles = manifest.files !== null && typeof manifest.files === 'object' ? manifest.files as Record<string, string> : {}
  const current = jobFiles(config, lane, node, cli, platform, path)
  const trigger = triggerFile(current)
  if (trigger === undefined || stagedFiles[trigger] === undefined) return refuse(`lane ${lane.name} is not in the staged schedule`)
  if (stagedFiles[trigger] !== sha256(current[trigger]!)) return refuse(`lane ${lane.name} changed after it was staged`)
}

const handoverStates = ['fencing', 'fenced', 'handed-over', 'restored', 'rolling-back', 'rolled-back', 'rollback-failed'] as const
export type HandoverState = typeof handoverStates[number]
type Handover = { state: HandoverState; legacy: string[] }

export const handoverNeedsRecovery = (state: HandoverState): boolean =>
  state === 'fencing' || state === 'fenced' || state === 'rolling-back' || state === 'rollback-failed'

const handoverFile = (directory: string, lane: Lane): string => join(directory, STAGED_DIRECTORY, `handover-${lane.name}.json`)

/** Where a handover keeps a legacy unit whose name Positronic's job takes. */
export const legacyCopy = (directory: string, lane: Lane, file: string): string => join(directory, STAGED_DIRECTORY, `legacy-${lane.name}`, file)

/**
 * Keep each legacy unit beside the handover record, then remove it, so Positronic's job can take its
 * name and a rollback can put it back. A copy already kept stays; one that
 * differs from the unit on disk refuses, and nothing is removed.
 */
export async function setAsideLegacy(directory: string, lane: Lane, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const text = await readMetadata([directory], join(directory, file))
    if (text === null) continue
    const copy = legacyCopy(directory, lane, file)
    const kept = await readMetadata([directory], copy)
    if (kept !== null && kept !== text) {
      throw new Error(`Cannot keep legacy job ${file}: ${copy} already holds a different copy; nothing was removed; fix: keep the one the old engine ran at that path, then repeat this command`)
    }
    if (kept === null) {
      await mkdir(dirname(copy), { recursive: true })
      await replaceFile(copy, text)
    }
    await rm(join(directory, file), { force: true })
  }
}

/** Write kept legacy units back under their own names. Returns the files that have no copy. */
export async function putBackLegacy(directory: string, lane: Lane, files: readonly string[]): Promise<string[]> {
  const missing: string[] = []
  for (const file of files) {
    const kept = await readMetadata([directory], legacyCopy(directory, lane, file))
    if (kept === null) missing.push(file)
    else await replaceFile(join(directory, file), kept)
  }
  return missing
}

/** Records, beside the staged jobs, which legacy files a lane's handover stopped and how it ended. */
export async function recordHandover(directory: string, config: InstallConfig, lane: Lane, state: HandoverState, legacy: readonly string[], now: Date): Promise<void> {
  if (!legacy.some(file => /\.(plist|timer)$/.test(file))) {
    throw new Error(`Cannot record handover for lane ${lane.name}: no legacy trigger (.plist or .timer) was stopped.`)
  }
  const path = handoverFile(directory, lane)
  if (state === 'fencing' && await readMetadata([directory], path) !== null && await readHandover(directory, config, lane, true) === null) {
    throw new Error(`Cannot fence lane ${lane.name}: ${path} belongs to another instance or lane.`)
  }
  await mkdir(join(directory, STAGED_DIRECTORY), { recursive: true })
  await replaceFile(path, `${JSON.stringify({ instance: config.name, folder: config.folder, lane: lane.name, state, legacy, at: now.toISOString() }, null, 2)}\n`)
}

/**
 * The legacy job files a lane's handover stopped, from its record. `positronic lane rollback`
 * starts only these: a legacy job that was already off before the cutover stays off.
 */
export async function readHandover(directory: string, config: InstallConfig, lane: Lane, optional: true): Promise<Handover | null>
export async function readHandover(directory: string, config: InstallConfig, lane: Lane): Promise<Handover>
export async function readHandover(directory: string, config: InstallConfig, lane: Lane, optional = false): Promise<Handover | null> {
  const path = handoverFile(directory, lane)
  const refuse = (reason: string): never => {
    throw new Error(`No handover record for lane ${lane.name}: ${reason}; nothing was changed. Only a lane that positronic lane on handed over from a legacy job can roll back; to stop Positronic's job alone, run ${repairCommand(config, `lane off ${lane.name}`)}`)
  }
  const text = await readMetadata([directory], path)
  if (text === null) return optional ? null : refuse(`${path} does not exist`)
  let record: { instance?: unknown; folder?: unknown; lane?: unknown; state?: unknown; legacy?: unknown }
  try { record = JSON.parse(text) as typeof record } catch { return refuse(`${path} is unreadable`) }
  if (record.instance !== config.name || record.folder !== config.folder || record.lane !== lane.name) {
    return optional ? null : refuse(`${path} belongs to another instance or lane`)
  }
  const state = handoverStates.find(value => value === record.state)
  if (state === undefined) return refuse(`${path} has an unknown handover state`)
  // A legacy unit with the name of the lane's own job is the lane's too; its copy is kept beside this record.
  const own = (['darwin', 'linux'] as const).flatMap(platform => laneJobNames(config, lane, platform))
  const legacy = Array.isArray(record.legacy) ? record.legacy.filter((file): file is string => typeof file === 'string' && !/[/\\]/.test(file) && (legacyJobLane(file) === lane.name || own.includes(file))) : []
  if (!legacy.some(file => /\.(plist|timer)$/.test(file))) return refuse(`${path} names no legacy job for lane ${lane.name}`)
  return { state, legacy }
}
