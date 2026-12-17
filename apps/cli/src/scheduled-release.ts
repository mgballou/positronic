import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { activeRuns } from './active-run.js'
import { command } from './command.js'
import type { Command } from './command.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'
import { doctor } from './doctor.js'
import { readConfig } from './install-config.js'
import { releaseRoot } from './install-release.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { upgrade, UPGRADE_DEFERRED } from './upgrade.js'
import { createFile, readMetadata } from '@positronic/runtime'

type Release = { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
type Asset = { name?: unknown; browser_download_url?: unknown }

export type ScheduledReleaseResult = {
  readonly note?: string
  readonly runtime?: string
  readonly changed: boolean
}

type Dependencies = {
  readonly fetch?: typeof fetch
  readonly command?: Command
  readonly upgrade?: typeof upgrade
  readonly doctor?: typeof doctor
  readonly active?: typeof activeRuns
  readonly extract?: (archive: string, directory: string, run: Command) => Promise<string>
}

const rcVersion = (value: string): { base: string; number: number } | null => {
  const match = /^(\d+\.\d+\.\d+)-rc\.(0|[1-9]\d*)$/.exec(value)
  return match === null ? null : { base: match[1]!, number: Number(match[2]) }
}

export function latestNewerRc(releases: readonly Release[], currentVersion: string): { tag: string; version: string; asset: string } | null {
  const current = rcVersion(currentVersion)
  if (current === null) return null
  const choices = releases.flatMap(release => {
    if (release.draft === true || release.prerelease !== true || typeof release.tag_name !== 'string') return []
    const tag = release.tag_name
    const match = /^v(\d+\.\d+\.\d+-rc\.(0|[1-9]\d*))$/.exec(tag)
    if (match === null) return []
    const version = match[1]!
    const candidate = rcVersion(version)
    if (candidate === null || candidate.base !== current.base || candidate.number <= current.number) return []
    if (!Array.isArray(release.assets)) return []
    const asset = (release.assets as Asset[]).find(item => item.name === `positronic-${version}.tgz` && typeof item.browser_download_url === 'string')
    return asset === undefined ? [] : [{ tag, version, asset: asset.browser_download_url as string, number: candidate.number }]
  })
  choices.sort((a, b) => b.number - a.number)
  const chosen = choices[0]
  return chosen === undefined ? null : { tag: chosen.tag, version: chosen.version, asset: chosen.asset }
}

async function currentVersion(runtime: string | undefined, packaged: string): Promise<string> {
  const root = runtime === undefined ? packaged : dirname(dirname(runtime))
  const text = await readMetadata([root], join(root, 'package.json'))
  if (text === null) throw new Error('Installed release has no package manifest')
  const manifest = JSON.parse(text) as { version?: unknown }
  if (typeof manifest.version !== 'string') throw new Error('Installed release has no version')
  return manifest.version
}

async function extractNpmRelease(archive: string, directory: string, run: Command): Promise<string> {
  const members = run('tar', ['-tzf', archive]).split(/\r?\n/).filter(Boolean)
  if (members.length === 0 || members.some(name => isAbsolute(name) || name.split('/').includes('..') || !name.startsWith('package/'))) {
    throw new Error('Downloaded release archive has an unsafe path')
  }
  run('tar', ['-xzf', archive, '-C', directory])
  const root = join(directory, 'package')
  const text = await readMetadata([root], join(root, 'package.json'))
  if (text === null) throw new Error('Downloaded release has no package manifest')
  const manifest = JSON.parse(text) as { version?: unknown }
  if (typeof manifest.version !== 'string' || !rcVersion(manifest.version)) throw new Error('Downloaded asset is not a release candidate package')
  return root
}

/**
 * Refresh the engine immediately before a scheduled lane starts. The old release
 * remains installed; on a failed health check, upgrade it back before returning.
 */
export async function updateBeforeScheduledRun(
  given: string,
  home = homedir(),
  env: Env = process.env,
  packaged = releaseRoot(),
  deps: Dependencies = {},
): Promise<ScheduledReleaseResult> {
  const config = await readConfig(given)
  const active = deps.active ?? activeRuns
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
  const installed = await currentVersion(config.runtime, packaged)
  if (rcVersion(installed) === null) return { changed: false }
  const request = deps.fetch ?? fetch
  try {
    const live = await active(config.name, stateDir(config.name, env, home), locks)
    if (live.length) return { changed: false }
  } catch (error) {
    return { changed: false, note: `Automatic release check could not rule out a live run; using ${installed}: ${error instanceof Error ? error.message : String(error)}` }
  }

  let releases: Release[]
  try {
    const response = await request('https://api.github.com/repos/mgballou/positronic/releases?per_page=100', {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    })
    if (!response.ok) throw new Error(`GitHub release lookup failed (${response.status})`)
    const body: unknown = await response.json()
    if (!Array.isArray(body)) throw new Error('GitHub release lookup returned an invalid response')
    releases = body as Release[]
  } catch (error) {
    return { changed: false, note: `Automatic release lookup failed; using ${installed}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const candidate = latestNewerRc(releases, installed)
  if (candidate === null) return { changed: false }

  const run = deps.command ?? command
  const update = deps.upgrade ?? upgrade
  const check = deps.doctor ?? doctor
  const previousRoot = config.runtime === undefined ? packaged : dirname(dirname(config.runtime))
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-rc-'))
  const archive = join(scratch, `positronic-${candidate.version}.tgz`)
  let installStarted = false
  try {
    const download = await request(candidate.asset)
    if (!download.ok) throw new Error(`Release download failed (${download.status})`)
    if (!await createFile(archive, new Uint8Array(await download.arrayBuffer()))) throw new Error('Could not stage the release archive')
    const newRoot = await (deps.extract ?? extractNpmRelease)(archive, scratch, run)

    // upgrade --apply performs its own active-run guard; the second check closes
    // the download interval before any instance or scheduler files can move.
    const beforeApply = await active(config.name, stateDir(config.name, env, home), locks)
    if (beforeApply.length) return { changed: false, note: `Release ${candidate.version} not installed: live run ${beforeApply.map(item => item.run).join(', ')}; using ${installed}.` }
    installStarted = true
    const applied = await update(given, home, env, true, newRoot, run)
    if (applied.code === UPGRADE_DEFERRED) return { changed: false, note: `Release ${candidate.version} not installed: a run became live; using ${installed}.` }
    if (applied.code !== 0) throw new Error(applied.stderr || `upgrade --apply exited ${applied.code}`)
    const health = await check(given, home, run, newRoot, env)
    if (health.code !== 0) throw new Error(health.stdout || health.stderr || `doctor exited ${health.code}`)
    const updated = await readConfig(given)
    if (updated.runtime === undefined) throw new Error('Upgrade did not set the instance runtime')
    return { changed: true, runtime: updated.runtime, note: `Automatic release update ${installed} -> ${candidate.version}; doctor passed.` }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (installStarted) {
      const restored = await update(given, home, env, true, previousRoot, run)
      if (restored.code !== 0) throw new Error(`Automatic release ${candidate.version} failed (${reason}); rollback to ${installed} failed: ${restored.stderr || restored.code}`)
    }
    return { changed: false, note: `Automatic release ${candidate.version} failed; using ${installed}: ${reason}` }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
