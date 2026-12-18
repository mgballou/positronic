import { readdir, mkdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import { instanceFolder, readConfig, writeConfig } from './install-config.js'
import { releaseRoot } from './install-release.js'
import { keptSkills, writeSkills } from './skills.js'
import type { Env, Result } from './control.js'
import { schedule } from './schedule-command.js'
import { repointJobs } from './scheduler.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { writeCapabilities } from './capabilities.js'
import { installedRuntime } from './installed-runtime.js'
import { claimInstance, registerInstance } from './instance-list.js'
import { activeRuns } from './active-run.js'
import { stateDir } from './control.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'

/** Exit status for an upgrade that must wait: the same command succeeds once the run ends (EX_TEMPFAIL). */
export const UPGRADE_DEFERRED = 75

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const paths: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) paths.push(...await files(path))
    else if (entry.isFile()) paths.push(path)
  }
  return paths
}

/** `load` reconciles and loads the lane jobs; `repoint` only names the new release in the job files, for a caller that is itself a lane job. */
export type UpgradeJobs = 'load' | 'repoint'

export async function upgrade(given: string, home: string, env: Env, apply = false, packaged = releaseRoot(), run: Command = command, jobs: UpgradeJobs = 'load'): Promise<Result> {
  const folder = instanceFolder(given)
  const config = await readConfig(folder)
  if (apply) {
    // A running daemon reads its pinned engine build until its run ends; installing a release now would move the pin under it.
    const running = await activeRuns(config.name, stateDir(config.name, env, home), machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) }))
    if (running.length > 0) {
      const names = running.map((run) => `${run.run} (pid ${run.pid})`).join(', ')
      return { code: UPGRADE_DEFERRED, stdout: '', stderr: `Upgrade deferred: ${config.name} has an active run: ${names}. Nothing was changed. Run the same command after the run ends; without --apply it previews the release now.\n` }
    }
  }
  const changes: string[] = []
  const kept: string[] = []
  for (const source of await files(join(packaged, 'skeleton'))) {
    const name = relative(join(packaged, 'skeleton'), source)
    const before = await readMetadata([folder], join(folder, name))
    const after = await readMetadata([packaged], source)
    if (before !== after) changes.push(`diff ${name}\n--- instance\n${before ?? '(missing)'}\n+++ release\n${after ?? ''}`)
    if (apply && before === null && after !== null) {
      await mkdir(dirname(join(folder, name)), { recursive: true })
      await replaceFile(join(folder, name), after)
    }
    // Existing instance edits are shown for review, never silently replaced.
  }
  if (apply) {
    await claimInstance(config, home, env)
    config.runtime = await installedRuntime(packaged, home, config.name)
    await writeConfig(config)
    await registerInstance(config, home, env)
    await writeSkills(config, home, env, packaged, kept)
    await writeCapabilities(config, home, env)
    const manifest = JSON.parse((await readMetadata([packaged], join(packaged, 'package.json')))!) as { version: string }
    await replaceFile(join(folder, '.positronic-version'), `${manifest.version}\n`)
    if (jobs === 'load') await schedule(config, home, run, packaged)
    else if (process.platform === 'darwin' || process.platform === 'linux') await repointJobs(config, home, process.platform, config.runtime, run)
  }
  return { code: 0, stdout: `${changes.join('\n')}\n${keptSkills(kept)}${apply ? 'Upgrade applied; instance files preserved.' : 'Preview; use --apply to refresh engine metadata and skills.'}\n`, stderr: '' }
}
