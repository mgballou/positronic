import { readdir, mkdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import { instanceFolder, readConfig, writeConfig } from './install-config.js'
import { validateConfig } from './config-validation.js'
import { releaseRoot } from './install-release.js'
import { installInstanceHooks } from './instance-hooks.js'
import { keptSkills, writeSkills } from './skills.js'
import type { Env, Result } from './control.js'
import { schedule } from './schedule-command.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { writeCapabilities } from './capabilities.js'
import { installedRuntime } from './installed-runtime.js'
import { claimInstance, registerInstance } from './instance-list.js'
import { activeRuns } from './active-run.js'
import { stateDir } from './control.js'
import { clearPending } from './release-pin.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { repointReleaseLink } from './release-link.js'
import { claudeWindowCeiling } from '../../../packages/deciding/src/headroom.js'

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

/** `load` reconciles and loads the lane jobs; `keep` leaves them alone, for a caller that is itself a lane job. */
export type UpgradeJobs = 'load' | 'keep'

export async function upgrade(given: string, home: string, env: Env, apply = false, packaged = releaseRoot(), run: Command = command, jobs: UpgradeJobs = 'load'): Promise<Result> {
  const folder = instanceFolder(given)
  let config = await readConfig(folder)
  if (apply) {
    // A running daemon reads its pinned engine build until its run ends; installing a release now would move the pin under it.
    const running = await activeRuns(config.name, stateDir(config.name, env, home), machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) }))
    if (running.length > 0) {
      const names = running.map((run) => `${run.run} (pid ${run.pid})`).join(', ')
      return { code: UPGRADE_DEFERRED, stdout: '', stderr: `Upgrade deferred: ${config.name} has an active run: ${names}. Nothing was changed. Run the same command after the run ends; without --apply it previews the release now.\n` }
    }
  }
  const changes: string[] = []
  // Older installers wrote 1 as the default. Current configs can use it as an explicit limit.
  const legacyPlaceholder = config.seedCeilingVersion === undefined && config.seeds.ceiling === 1
  const ceiling = legacyPlaceholder ? claudeWindowCeiling(config.pools) : config.seeds.ceiling
  if (ceiling !== config.seeds.ceiling) changes.push(`Correct seeds.ceiling: 1% → ${String(ceiling)}%`)
  const kept: string[] = []
  let link: Awaited<ReturnType<typeof repointReleaseLink>> | undefined
  /** What the scheduler did with the lane jobs. It holds them, so no lane fires, until the run pane answers. */
  let lanes = ''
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
    await installInstanceHooks(folder, packaged, run)
    const runtime = await installedRuntime(packaged, home, config.name)
    config = validateConfig({ ...config, runtime, seedCeilingVersion: 1, seeds: { ...config.seeds, ceiling } })
    link = await repointReleaseLink(home, config.name, runtime)
    await writeConfig(config)
    config = await readConfig(folder)
    // A person chose this release, so no scheduled start may undo it as an update that never finished.
    if (jobs === 'load') await clearPending(config.name, env, home)
    await registerInstance(config, home, env)
    await writeSkills(config, home, env, packaged, kept)
    await writeCapabilities(config, home, env)
    const manifest = JSON.parse((await readMetadata([packaged], join(packaged, 'package.json')))!) as { version: string }
    await replaceFile(join(folder, '.positronic-version'), `${manifest.version}\n`)
    if (jobs === 'load') lanes = await schedule(config, home, run, packaged)
  }
  const linkNote = link === undefined ? '' : ({
    updated: 'Updated ~/.local/bin/positronic.', absent: 'No ~/.local/bin/positronic link; left it absent.',
    'regular-file': '~/.local/bin/positronic is a regular file; left it unchanged.', foreign: '~/.local/bin/positronic points outside this instance releases; left it unchanged.',
  } as const)[link]
  return { code: 0, stdout: `${changes.join('\n')}\n${keptSkills(kept)}${apply ? `Upgrade applied; instance files preserved. ${linkNote}` : 'Preview; use --apply to refresh engine metadata and skills.'}\n${lanes}`, stderr: '' }
}
