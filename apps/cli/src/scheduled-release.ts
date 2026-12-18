import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createFile, readMetadata } from '@positronic/runtime'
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
import { upgrade, UPGRADE_DEFERRED } from './upgrade.js'

type Release = { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
type Asset = { name?: unknown; browser_download_url?: unknown }
type Candidate = { readonly tag: string; readonly version: string; readonly asset: string }

export type ReleaseDependencies = {
  readonly fetch?: typeof fetch
  readonly command?: Command
  readonly upgrade?: typeof upgrade
  readonly doctor?: (runtime: string, folder: string, env: Env) => Promise<Result>
  readonly active?: typeof activeRuns
  readonly extract?: (archive: string, directory: string, run: Command) => Promise<string>
  /** How long to wait for another scheduled start of this instance to finish its own release check. */
  readonly wait?: number
}

const RELEASES = 'https://api.github.com/repos/mgballou/positronic/releases?per_page=100'
const LOOKUP_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 120_000
const DOCTOR_TIMEOUT_MS = 120_000
/** Longer than one lookup, download and doctor together. */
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

/** Doctor as the new release runs it, so a release whose CLI cannot start fails here and not in the run. */
const installedDoctor = (runtime: string, folder: string, env: Env): Promise<Result> => new Promise(resolve => {
  execFile(process.execPath, [runtime, 'doctor', '--folder', folder], { env, encoding: 'utf8', timeout: DOCTOR_TIMEOUT_MS }, (error, stdout, stderr) => {
    resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr: stderr || (error === null ? '' : error.message) })
  })
})

/** The failed checks, so the reason survives the run log's length limit. */
const doctorReason = (health: Result): string => {
  const red = health.stdout.split('\n').filter(line => line.startsWith('red '))
  return red.join('; ') || health.stderr.trim() || `doctor exited ${health.code}`
}

/**
 * The instance's pinned runtime when this process runs a different installed release of the same
 * instance: an upgrade moved the pin after the job file was loaded, or while this start waited.
 * A development checkout or an npx run is nobody's installed release and stays as it is.
 */
export async function pinnedRuntime(config: InstallConfig, own = releaseRoot()): Promise<string | undefined> {
  if (config.runtime === undefined) return undefined
  const [pinned, running] = await Promise.all([realpath(config.runtime), realpath(own)]).catch(() => [undefined, undefined])
  if (pinned === undefined || running === undefined) return undefined
  const root = dirname(dirname(pinned))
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

/** Put the previous release back. The pin is what later runs start on, so it is checked whatever `upgrade` says. */
async function restore(site: Site, previous: InstallConfig, run: Command): Promise<string> {
  const root = previous.runtime === undefined ? site.packaged : dirname(dirname(previous.runtime))
  let problem = ''
  try {
    const restored = await (site.deps.upgrade ?? upgrade)(site.folder, site.home, site.env, true, root, run, 'repoint')
    if (restored.code !== 0) problem = restored.stderr.trim() || `upgrade --apply exited ${restored.code}`
  } catch (error) { problem = message(error) }
  const now = await readConfig(site.folder)
  if (previous.runtime !== undefined && now.runtime !== previous.runtime) await writeConfig({ ...now, runtime: previous.runtime })
  return problem === '' ? '' : `; restoring it was incomplete: ${problem}`
}

async function install(site: Site, config: InstallConfig, installed: string, candidate: Candidate, isLive: () => Promise<boolean>): Promise<Omit<ReleaseCheck, 'release'>> {
  const run = site.deps.command ?? command
  let started = false, scratch: string | undefined
  try {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-rc-'))
    const download = await (site.deps.fetch ?? fetch)(candidate.asset, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
    if (!download.ok) throw new Error(`download answered ${download.status}`)
    const archive = join(scratch, `positronic-${candidate.version}.tgz`)
    if (!await createFile(archive, new Uint8Array(await download.arrayBuffer()))) throw new Error('could not stage the release archive')
    const fresh = await (site.deps.extract ?? extractNpmRelease)(archive, scratch, run)
    const version = await releaseVersion(fresh)
    if (version !== candidate.version) throw new Error(`the archive holds ${version}`)
    // A run can start by hand during the download.
    if (await isLive()) return { note: `Release ${candidate.version} not installed: a run became live; using ${installed}.` }
    started = true
    const applied = await (site.deps.upgrade ?? upgrade)(site.folder, site.home, site.env, true, fresh, run, 'repoint')
    if (applied.code === UPGRADE_DEFERRED) return { note: `Release ${candidate.version} not installed: a run became live; using ${installed}.` }
    if (applied.code !== 0) throw new Error(applied.stderr.trim() || `upgrade --apply exited ${applied.code}`)
    const { runtime } = await readConfig(site.folder)
    if (runtime === undefined) throw new Error('upgrade did not set the instance runtime')
    const health = await (site.deps.doctor ?? installedDoctor)(runtime, site.folder, site.env)
    if (health.code !== 0) throw new Error(doctorReason(health))
    return { runtime, note: `Automatic release update ${installed} -> ${candidate.version}; doctor passed.` }
  } catch (error) {
    const incomplete = started ? await restore(site, config, run) : ''
    return { note: `Automatic release ${candidate.version} failed; using ${installed}${incomplete}: ${message(error)}` }
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function refresh(site: Site): Promise<Omit<ReleaseCheck, 'release'>> {
  let found
  try {
    const config = await readConfig(site.folder)
    if (await readFence(config.name, site.env, site.home) !== null) return { note: 'Automatic release check skipped: the instance is fenced for cutover.' }
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(site.env, site.home) })
    const isLive = async () => (await (site.deps.active ?? activeRuns)(config.name, stateDir(config.name, site.env, site.home), locks)).length > 0
    if (await isLive()) return {}
    const moved = await pinnedRuntime(config, site.packaged)
    if (moved !== undefined) return { runtime: moved }
    const installed = await releaseVersion(config.runtime === undefined ? site.packaged : dirname(dirname(config.runtime)))
    if (rcOrder(installed) === null) return {}
    const candidate = latestNewerRc(await lookUp(site.deps.fetch ?? fetch), installed)
    if (candidate === null) return {}
    found = { config, installed, candidate, isLive }
  } catch (error) {
    return { note: `Automatic release check failed; the installed release stays: ${message(error)}` }
  }
  return install(site, found.config, found.installed, found.candidate, found.isLive)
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
  if (taken.kind === 'busy') return { note: 'Automatic release check skipped: another scheduled start still holds it.', release: async () => undefined }
  const release = async () => { await taken.lock.release() }
  try { return { ...await refresh({ folder, home, env, packaged, deps }), release } }
  catch (error) { await release(); throw error }
}
