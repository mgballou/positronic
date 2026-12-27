import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createFile, readMetadata, replaceFile } from '@positronic/runtime'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import type { ReleaseCheck } from '../../daemon/src/release-restart.js'
import { activeRuns } from './active-run.js'
import { command } from './command.js'
import type { Command } from './command.js'
import { stateDir } from './control.js'
import type { Env, Result } from './control.js'
import { readFence } from './cutover-marker.js'
import { readConfig, writeConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { releaseRoot } from './install-release.js'
import { clearPending, configPath, exists, pinnedRuntime, readPin, releaseCheckLock, rootOf, unfinished, writePending } from './release-pin.js'
import type { Pending, Pin } from './release-pin.js'
import { repointJobs } from './scheduler.js'
import { upgrade, UPGRADE_DEFERRED } from './upgrade.js'

type Release = { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
type Asset = { name?: unknown; browser_download_url?: unknown }
type Candidate = { readonly tag: string; readonly version: string; readonly asset: string }

export type ReleaseDependencies = {
  readonly fetch?: typeof fetch
  readonly command?: Command
  /** The unpacked release applies itself; the previous one is put back by this process. */
  readonly apply?: (runtime: string, folder: string, env: Env) => Promise<Result>
  readonly restore?: typeof upgrade
  readonly doctor?: (runtime: string, folder: string, env: Env) => Promise<Result>
  readonly active?: typeof activeRuns
  readonly extract?: (archive: string, directory: string, run: Command) => Promise<string>
  /** How long to wait for another scheduled start of this instance to finish its own release check. */
  readonly wait?: number
}

const RELEASES = 'https://api.github.com/repos/mgballou/positronic/releases?per_page=100'
const LOOKUP_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 120_000
const CLI_TIMEOUT_MS = 120_000
/** Longer than every step of one check at its limit, so no second start boots a run while the first still moves the pin. */
const LOCK_WAIT_MS = 900_000

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** `major.minor.patch-rc.n` as numbers, most significant first. */
const rcOrder = (version: string): readonly number[] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)-rc\.(0|[1-9]\d*)$/.exec(version)
  return match === null ? null : match.slice(1).map(Number)
}
const compare = (a: readonly number[], b: readonly number[]): number => {
  for (const [index, value] of a.entries()) if (value !== b[index]) return value - b[index]!
  return 0
}

/** The newest published release candidate above `currentVersion`, a later base version included. */
export function latestNewerRc(releases: readonly Release[], currentVersion: string): Candidate | null {
  const current = rcOrder(currentVersion)
  if (current === null) return null
  let best: { readonly candidate: Candidate; readonly order: readonly number[] } | null = null
  for (const release of releases) {
    if (release.draft === true || release.prerelease !== true || typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) continue
    const version = release.tag_name.replace(/^v/, '')
    const order = rcOrder(version)
    if (order === null || compare(order, best?.order ?? current) <= 0) continue
    const asset = (release.assets as Asset[]).find(item => item.name === `positronic-${version}.tgz`)?.browser_download_url
    if (typeof asset === 'string') best = { candidate: { tag: release.tag_name, version, asset }, order }
  }
  return best?.candidate ?? null
}

async function releaseVersion(root: string): Promise<string> {
  const text = await readMetadata([root], join(root, 'package.json'))
  if (text === null) throw new Error(`${root} has no package manifest`)
  const { version } = JSON.parse(text) as { version?: unknown }
  if (typeof version !== 'string') throw new Error(`${root} has no version`)
  return version
}

async function extractNpmRelease(archive: string, directory: string, run: Command): Promise<string> {
  const members = run('tar', ['-tzf', archive]).split(/\r?\n/).filter(Boolean)
  if (members.length === 0 || members.some(name => isAbsolute(name) || name.split('/').includes('..') || !name.startsWith('package/'))) {
    throw new Error('Downloaded release archive has an unsafe path')
  }
  run('tar', ['-xzf', archive, '-C', directory])
  return join(directory, 'package')
}

/** One command of a release's own CLI: its upgrade writes what its doctor expects, and a release that cannot start fails here and not in the run. */
const ownCli = (verb: 'upgrade' | 'doctor', ...flags: string[]) => (runtime: string, folder: string, env: Env): Promise<Result> => new Promise(resolve => {
  execFile(process.execPath, [runtime, verb, '--folder', folder, ...flags], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
    resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr: stderr || (error === null ? '' : error.message) })
  })
})

/** The failed checks, so the reason survives the run log's length limit. */
const doctorReason = (health: Result): string => {
  const red = health.stdout.split('\n').filter(line => line.startsWith('red '))
  return red.join('; ') || health.stderr.trim() || `doctor exited ${health.code}`
}

async function lookUp(request: typeof fetch): Promise<readonly Release[]> {
  const response = await request(RELEASES, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  const body: unknown = await response.json()
  if (!Array.isArray(body)) throw new Error('GitHub gave no release list')
  return body as Release[]
}

type Site = { readonly folder: string; readonly home: string; readonly env: Env; readonly packaged: string; readonly deps: ReleaseDependencies }
type Found = Omit<ReleaseCheck, 'release'> & { readonly live?: true }

const repoint = async (site: Site, config: InstallConfig, runtime: string): Promise<void> => {
  if (process.platform === 'darwin' || process.platform === 'linux') await repointJobs(config, site.home, process.platform, runtime, site.deps.command)
}

/** Put the previous release back, its pin first: later runs start on that, whatever else fails here. */
async function restore(site: Site, instance: string, { previous, config: saved }: Pending): Promise<string> {
  // Keep what a person has edited since, unless this release can no longer read the file.
  const now = await readConfig(site.folder).catch(() => null)
  if (now === null) await replaceFile(configPath(site.folder), saved)
  else await writeConfig({ ...now, runtime: previous })
  let problem = ''
  try {
    const restored = await (site.deps.restore ?? upgrade)(site.folder, site.home, site.env, true, rootOf(previous), site.deps.command ?? command, 'keep')
    if (restored.code !== 0) problem = restored.stderr.trim() || `upgrade --apply exited ${restored.code}`
    await repoint(site, await readConfig(site.folder), previous)
  } catch (error) { problem = message(error) }
  await clearPending(instance, site.env, site.home)
  return problem === '' ? '' : `; restoring it was incomplete: ${problem}`
}

/** Undo an update whose check was killed. The caller holds the lock and has seen no live run. */
async function undoUnfinished(site: Site, pin: Pin): Promise<string | undefined> {
  const pending = await unfinished(pin, site.env, site.home)
  if (pending === null) return undefined
  if (!await exists(pending.previous)) {
    await clearPending(pin.name, site.env, site.home)
    return `The update to ${pending.version} did not finish, and the release before it is gone.`
  }
  const incomplete = await restore(site, pin.name, pending)
  return `The update to ${pending.version} did not finish; its previous release is back${incomplete}.`
}

/**
 * Apply the unpacked release and hold it to its own doctor. The job files move last, so a kill
 * before then leaves them on the previous release. From the apply on, the config is the new
 * release's: only its pin is read here.
 */
async function applyRelease(site: Site, before: InstallConfig, fresh: string): Promise<string | 'deferred'> {
  const applied = await (site.deps.apply ?? ownCli('upgrade', '--apply', '--keep-jobs'))(join(fresh, 'bin/positronic.mjs'), site.folder, site.env)
  if (applied.code === UPGRADE_DEFERRED) return 'deferred'
  if (applied.code !== 0) throw new Error(applied.stderr.trim() || `upgrade --apply exited ${applied.code}`)
  const { runtime } = await readPin(site.folder)
  if (runtime === undefined) throw new Error('upgrade did not set the instance runtime')
  const health = await (site.deps.doctor ?? ownCli('doctor'))(runtime, site.folder, site.env)
  if (health.code !== 0) throw new Error(doctorReason(health))
  await repoint(site, before, runtime)
  return runtime
}

type Plan = { readonly config: InstallConfig; readonly previous: string; readonly installed: string; readonly candidate: Candidate; readonly isLive: () => Promise<boolean> }

async function install(site: Site, { config, previous, installed, candidate, isLive }: Plan): Promise<Found> {
  const deferred: Found = { live: true, note: `Release ${candidate.version} not installed: a run became live; using ${installed}.` }
  let pending: Pending | undefined, scratch: string | undefined
  try {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-rc-'))
    const download = await (site.deps.fetch ?? fetch)(candidate.asset, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
    if (!download.ok) throw new Error(`download answered ${download.status}`)
    const archive = join(scratch, `positronic-${candidate.version}.tgz`)
    if (!await createFile(archive, new Uint8Array(await download.arrayBuffer()))) throw new Error('could not stage the release archive')
    const fresh = await (site.deps.extract ?? extractNpmRelease)(archive, scratch, site.deps.command ?? command)
    const version = await releaseVersion(fresh)
    if (version !== candidate.version) throw new Error(`the archive holds ${version}`)
    // A run can start by hand during the download.
    if (await isLive()) return deferred
    pending = { version, previous, config: (await readMetadata([site.folder], configPath(site.folder)))! }
    await writePending(config.name, pending, site.env, site.home)
    const runtime = await applyRelease(site, config, fresh)
    await clearPending(config.name, site.env, site.home)
    return runtime === 'deferred' ? deferred : { runtime, note: `Automatic release update ${installed} -> ${candidate.version}; doctor passed.` }
  } catch (error) {
    const incomplete = pending === undefined ? '' : await restore(site, config.name, pending)
    return { note: `Automatic release ${candidate.version} failed; using ${installed}${incomplete}: ${message(error)}` }
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

const liveRuns = (site: Site, { name }: Pin) => (site.deps.active ?? activeRuns)(name, stateDir(name, site.env, site.home), machineLocks({ instance: name, root: defaultLocksRoot(site.env, site.home) }))

async function refresh(site: Site): Promise<Found> {
  let plan: Plan, undone: string | undefined
  const noted = (found: Found): Found => undone === undefined ? found : { ...found, note: found.note === undefined ? undone : `${undone} ${found.note}` }
  try {
    const pin = await readPin(site.folder)
    if (await readFence(pin.name, site.env, site.home) !== null) return { note: 'Automatic release check skipped: the instance is fenced for cutover.' }
    const running = await liveRuns(site, pin)
    if (running.length > 0) {
      // The run may have been started on a release installed since this process began. Joining it there moves no pin.
      const moved = await pinnedRuntime(pin, site.packaged, site.env, site.home)
      return moved === undefined ? { note: `Automatic release check skipped: ${running.map(run => run.run).join(', ')} is live.`, live: true } : { runtime: moved, live: true }
    }
    undone = await undoUnfinished(site, pin)
    const moved = await pinnedRuntime(await readPin(site.folder), site.packaged, site.env, site.home)
    if (moved !== undefined) return noted({ runtime: moved })
    const config = await readConfig(site.folder)
    if (config.runtime === undefined) return noted({})
    const installed = await releaseVersion(rootOf(config.runtime))
    if (rcOrder(installed) === null) return noted({})
    const candidate = latestNewerRc(await lookUp(site.deps.fetch ?? fetch), installed)
    if (candidate === null) return noted({})
    plan = { config, previous: config.runtime, installed, candidate, isLive: async () => (await liveRuns(site, config)).length > 0 }
  } catch (error) {
    return noted({ note: `Automatic release check failed; the installed release stays: ${message(error)}` })
  }
  return noted(await install(site, plan))
}

/** The lock that keeps two scheduled starts of one instance from installing or restoring over each other. */
const takeLock = (name: string, env: Env, home: string, wait = LOCK_WAIT_MS) => machineLocks({ instance: name, root: defaultLocksRoot(env, home) })
  .acquire({ kind: 'resource', resource: releaseCheckLock(name) }, { wait, poll: 250 })
  .catch((error: unknown) => ({ kind: 'unreadable' as const, why: message(error) }))

/**
 * Undo an update that a killed check left behind, before anything reads the whole config: the
 * release that never passed doctor may have written settings this one refuses. `runtime` is set
 * when this process is that unproven release, and so must leave the undoing to the one before it.
 */
export async function recoverRelease(folder: string, home = homedir(), env: Env = process.env, packaged = releaseRoot(), deps: ReleaseDependencies = {}): Promise<Found> {
  const site = { folder, home, env, packaged, deps }
  const pin = await readPin(folder)
  if (await unfinished(pin, env, home).catch(() => null) === null) return {}
  // Another start may be in the middle of that very update; its lock says so.
  const taken = await takeLock(pin.name, env, home, deps.wait)
  if (taken.kind !== 'held') return {}
  try {
    const now = await readPin(folder)
    const pending = await unfinished(now, env, home)
    if (pending === null || (await liveRuns(site, now)).length > 0) return {}
    const [own, pinned] = await Promise.all([realpath(packaged), realpath(rootOf(now.runtime!))]).catch(() => [0, 1])
    if (own === pinned && now.runtime !== pending.previous && await exists(pending.previous)) return { runtime: pending.previous }
    const note = await undoUnfinished(site, now)
    return note === undefined ? {} : { note }
  } catch (error) {
    return { note: `An unfinished release update could not be undone: ${message(error)}` }
  } finally { await taken.lock.release() }
}

/**
 * Bring the engine to the newest published release candidate just before a new scheduled run starts.
 *
 * Nothing is installed while any run of the instance is live. A failed download, install or doctor
 * puts the previous release back, and the run starts on that; `note` says why, for the run log.
 * `runtime` names the release the caller must hand over to. The machine lock stays held until the
 * caller calls `release`, once its run holds its claim, so no second scheduled start can install or
 * restore a release under a run that is still booting.
 *
 * A failed check never stops the run. The one error it throws is a pin it could not put back.
 */
export async function checkRelease(folder: string, home = homedir(), env: Env = process.env, packaged = releaseRoot(), deps: ReleaseDependencies = {}): Promise<ReleaseCheck> {
  const { name } = await readPin(folder)
  const taken = await takeLock(name, env, home, deps.wait)
  if (taken.kind !== 'held') {
    const why = taken.kind === 'busy' ? 'another scheduled start still holds it' : taken.why
    return { note: `Automatic release check skipped: ${why}.`, release: async () => undefined }
  }
  const release = async () => { await taken.lock.release() }
  try {
    const { live, ...found } = await refresh({ folder, home, env, packaged, deps })
    if (live !== true) return { ...found, release }
    // The live run already keeps installs away, and this start may wait hours for it to make way.
    await release()
    return { ...found, release: async () => undefined }
  } catch (error) { await release(); throw error }
}
