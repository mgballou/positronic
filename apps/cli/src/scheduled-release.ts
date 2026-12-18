import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createFile, readMetadata, readText, replaceFile } from '@positronic/runtime'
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
/** A slow check takes a minute or two; past this, a second start goes on without one. */
const LOCK_WAIT_MS = 300_000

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

/** A release that is being installed and has not passed doctor. It outlives a kill, so the next start can put `previous` back. */
type Pending = { readonly version: string; readonly previous: string }
const pendingPath = (instance: string, env: Env, home: string): string => join(stateDir(instance, env, home), 'release-pending.json')
const rootOf = (runtime: string): string => dirname(dirname(runtime))

/** The unproven release the instance is pinned to, if any. A pin somebody has moved since is theirs. */
async function unproven(config: InstallConfig, env: Env, home: string): Promise<Pending | null> {
  const text = await readText(pendingPath(config.name, env, home))
  if (text === null || config.runtime === undefined) return null
  const pending = JSON.parse(text) as Pending
  return basename(rootOf(config.runtime)) === pending.version ? pending : null
}

/**
 * The instance's pinned runtime when this process runs a different installed release of the same
 * instance: an upgrade moved the pin after the job file was loaded, or while this start waited.
 * A development checkout or an npx run is nobody's installed release and stays as it is, and no
 * start moves to a release that has not passed doctor.
 */
export async function pinnedRuntime(config: InstallConfig, own = releaseRoot(), env: Env = process.env, home = homedir()): Promise<string | undefined> {
  if (config.runtime === undefined || await unproven(config, env, home).catch(() => null) !== null) return undefined
  const [pinned, running] = await Promise.all([realpath(config.runtime), realpath(own)]).catch(() => [undefined, undefined])
  if (pinned === undefined || running === undefined) return undefined
  const root = rootOf(pinned)
  return root !== running && dirname(root) === dirname(running) ? config.runtime : undefined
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

/** Put the previous release back. The pin is what later runs start on, so it is checked whatever `upgrade` says. */
async function restore(site: Site, previous: string): Promise<string> {
  let problem = ''
  try {
    const restored = await (site.deps.restore ?? upgrade)(site.folder, site.home, site.env, true, rootOf(previous), site.deps.command ?? command, 'keep')
    if (restored.code !== 0) problem = restored.stderr.trim() || `upgrade --apply exited ${restored.code}`
    await repoint(site, await readConfig(site.folder), previous)
  } catch (error) { problem = message(error) }
  const now = await readConfig(site.folder)
  if (now.runtime !== previous) await writeConfig({ ...now, runtime: previous })
  await rm(pendingPath(now.name, site.env, site.home), { force: true })
  return problem === '' ? '' : `; restoring it was incomplete: ${problem}`
}

/** Apply the unpacked release and hold it to its own doctor. The job files move last, so a kill before then leaves them on the previous release. */
async function applyRelease(site: Site, fresh: string): Promise<string | 'deferred'> {
  const applied = await (site.deps.apply ?? ownCli('upgrade', '--apply', '--keep-jobs'))(join(fresh, 'bin/positronic.mjs'), site.folder, site.env)
  if (applied.code === UPGRADE_DEFERRED) return 'deferred'
  if (applied.code !== 0) throw new Error(applied.stderr.trim() || `upgrade --apply exited ${applied.code}`)
  const config = await readConfig(site.folder)
  if (config.runtime === undefined) throw new Error('upgrade did not set the instance runtime')
  const health = await (site.deps.doctor ?? ownCli('doctor'))(config.runtime, site.folder, site.env)
  if (health.code !== 0) throw new Error(doctorReason(health))
  await repoint(site, config, config.runtime)
  return config.runtime
}

type Plan = { readonly instance: string; readonly previous: string; readonly installed: string; readonly candidate: Candidate; readonly isLive: () => Promise<boolean> }

async function install(site: Site, { instance, previous, installed, candidate, isLive }: Plan): Promise<Found> {
  const pending = pendingPath(instance, site.env, site.home)
  const deferred = { note: `Release ${candidate.version} not installed: a run became live; using ${installed}.` }
  let started = false, scratch: string | undefined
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
    await mkdir(dirname(pending), { recursive: true })
    started = true
    await replaceFile(pending, `${JSON.stringify({ version, previous } satisfies Pending)}\n`)
    const runtime = await applyRelease(site, fresh)
    await rm(pending, { force: true })
    return runtime === 'deferred' ? deferred : { runtime, note: `Automatic release update ${installed} -> ${candidate.version}; doctor passed.` }
  } catch (error) {
    const incomplete = started ? await restore(site, previous) : ''
    return { note: `Automatic release ${candidate.version} failed; using ${installed}${incomplete}: ${message(error)}` }
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function refresh(site: Site): Promise<Found> {
  let plan: Plan
  try {
    let config = await readConfig(site.folder)
    if (await readFence(config.name, site.env, site.home) !== null) return { note: 'Automatic release check skipped: the instance is fenced for cutover.' }
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(site.env, site.home) })
    const live = () => (site.deps.active ?? activeRuns)(config.name, stateDir(config.name, site.env, site.home), locks)
    const running = await live()
    if (running.length > 0) return { note: `Automatic release check skipped: ${running.map(run => run.run).join(', ')} is live.`, live: true }
    // This start holds the lock, so whoever left an unproven release behind was killed.
    const left = await unproven(config, site.env, site.home)
    if (left !== null) {
      await restore(site, left.previous)
      config = await readConfig(site.folder)
    }
    const moved = await pinnedRuntime(config, site.packaged, site.env, site.home)
    if (moved !== undefined) return { runtime: moved }
    if (config.runtime === undefined) return {}
    const installed = await releaseVersion(rootOf(config.runtime))
    if (rcOrder(installed) === null) return {}
    const candidate = latestNewerRc(await lookUp(site.deps.fetch ?? fetch), installed)
    if (candidate === null) return {}
    plan = { instance: config.name, previous: config.runtime, installed, candidate, isLive: async () => (await live()).length > 0 }
  } catch (error) {
    return { note: `Automatic release check failed; the installed release stays: ${message(error)}` }
  }
  return install(site, plan)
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
  const { name } = await readConfig(folder)
  const taken = await machineLocks({ instance: name, root: defaultLocksRoot(env, home) })
    .acquire({ kind: 'resource', resource: `release-check-${name}` }, { wait: deps.wait ?? LOCK_WAIT_MS, poll: 250 })
    .catch((error: unknown) => ({ kind: 'unreadable' as const, why: message(error) }))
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
