/**
 * Conflict row Q: a lane against a background job. The daemon runs a pinned
 * engine build: an upgrade writes a new release folder beside the old one and
 * never replaces files a running engine reads, and `upgrade --apply` waits
 * while a run is active (proposal 007, row Q).
 *
 * The wait tests boot a real daemon session on a scratch instance, so it holds
 * the machine's run claim as the daemon process does, then run the upgrade
 * command against that instance: once as a function with stubbed scheduler
 * tools, once as the documented SETUP.md route through the built release's
 * `positronic` entry point. Nothing here touches the installed runtime or a
 * live instance; the daemon is a session in this process, not a scheduled job.
 */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { boot } from '../../../daemon/src/main.js'
import { instant } from '../../../../packages/deciding/src/index.js'
import { init } from '../../src/install.js'
import { readConfig, writeConfig } from '../../src/install-config.js'
import { installedRuntime } from '../../src/installed-runtime.js'
import { UPGRADE_DEFERRED, upgrade } from '../../src/upgrade.js'
import { installFixture } from '../install-fixture.js'
import { readmeRoutes } from '../readme-routes.js'
import { closeScratchRelease, scratchInstall } from '../scratch-install.js'

afterAll(closeScratchRelease)

/** Boot a daemon session on an installed instance: it holds the run claim until it closes. */
async function bootRun(folder: string, home: string, run: string) {
  const config = await readConfig(folder)
  config.lanes = [{ name: 'night', at: '23:00', until: '08:00', on: true }]
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: join(home, '.local/state') }
  return boot(['--config', folder, '--lane', 'night', '--run', run], env, {
    scheduled: { title: run, deadline: instant(Date.now() + 3_600_000), concurrency: 1, claimLane: 'night', poolCaps: {} },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: 'idle' }),
  })
}

const releases = async (home: string): Promise<string[]> =>
  (await readdir(join(home, '.local/share/positronic/nova/releases')).catch(() => [])).sort()

const release = async (home: string, version: string, marker: string): Promise<string> => {
  const pkg = join(home, `package-${version}`)
  await mkdir(join(pkg, 'bin'), { recursive: true })
  await mkdir(join(pkg, 'engine'))
  await mkdir(join(pkg, 'skeleton'))
  await mkdir(join(pkg, 'skills'))
  await writeFile(join(pkg, 'bin/positronic.mjs'), `// ${marker}\n`)
  await writeFile(join(pkg, 'engine/runtime.mjs'), `// ${marker}\n`)
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ version }))
  return pkg
}

describe('Q: an upgrade does not rebuild the engine a run uses', () => {
  it('installs each release in its own folder and leaves the pinned one as it was', async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-pin-'))
    try {
      const pinned = await installedRuntime(await release(home, '0.1.0', 'old build'), home, 'nova')
      const next = await installedRuntime(await release(home, '0.2.0', 'new build'), home, 'nova')

      expect(next).not.toBe(pinned)
      expect(pinned).toContain('/releases/0.1.0/')
      expect(await readFile(pinned, 'utf8')).toContain('old build')
      expect(await readFile(join(pinned, '../../engine/runtime.mjs'), 'utf8')).toContain('old build')
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  it('keeps one instance releases apart from another instance', async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-pin-'))
    try {
      const pkg = await release(home, '0.1.0', 'build')

      const nova = await installedRuntime(pkg, home, 'nova')
      const vega = await installedRuntime(pkg, home, 'vega')

      expect(nova).toContain('/nova/releases/')
      expect(vega).toContain('/vega/releases/')
    } finally { await rm(home, { recursive: true, force: true }) }
  })

})

describe('Q: an upgrade waits for an active run', () => {
  it('refuses to apply an upgrade while a run is active, still previews it, and applies at the run boundary', async () => {
    const fixture = await installFixture()
    const env = {}
    const answers = ['nova', fixture.folder, 'codex', '', '']
    let day: Awaited<ReturnType<typeof bootRun>> | undefined
    try {
      expect((await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)).code).toBe(0)
      expect((await readConfig(fixture.folder)).runtime).toContain('/0.1.0/')
      await writeFile(join(fixture.pkg, 'package.json'), '{"version":"0.2.0"}')
      await writeFile(join(fixture.pkg, 'skeleton/new-feature.md'), 'new content')
      day = await bootRun(fixture.folder, fixture.home, 'q-run')

      // During the run: apply is deferred and changes nothing.
      const before = await readFile(join(fixture.folder, 'positronic.config.json'), 'utf8')
      const refused = await upgrade(fixture.folder, fixture.home, env, true, fixture.pkg, fixture.run)
      expect(refused.code).toBe(UPGRADE_DEFERRED)
      expect(refused.stderr).toContain('Upgrade deferred')
      expect(refused.stderr).toContain('q-run')
      expect(await readFile(join(fixture.folder, 'positronic.config.json'), 'utf8')).toBe(before)
      expect(await releases(fixture.home)).toEqual(['0.1.0'])
      await expect(readFile(join(fixture.folder, 'new-feature.md'), 'utf8')).rejects.toThrow()
      expect(await readFile(join(fixture.folder, '.positronic-version'), 'utf8')).toBe('0.1.0\n')

      // The preview writes nothing, so it stays available.
      const calls = fixture.calls.length
      const preview = await upgrade(fixture.folder, fixture.home, env, false, fixture.pkg, fixture.run)
      expect(fixture.calls.length).toBe(calls) // no scheduler tool ran: reconciling jobs could restart a lane job
      expect(preview.code).toBe(0)
      expect(preview.stdout).toContain('Preview')

      // The run ends: the daemon writes run.ended and releases its claim.
      // The run ends. The development daemon keeps polling and keeps its claim, so the log's `run.ended` is what frees the upgrade.
      await day.log.append({ kind: 'run.ended', outcome: 'finished', at: day.now, origin: { kind: 'schedule' }, causedBy: null })

      const applied = await upgrade(fixture.folder, fixture.home, env, true, fixture.pkg, fixture.run)
      expect(applied.code).toBe(0)
      expect(applied.stdout).toContain('Upgrade applied')
      expect((await readConfig(fixture.folder)).runtime).toContain('/0.2.0/')
      expect(await releases(fixture.home)).toEqual(['0.1.0', '0.2.0'])
      expect(await readFile(join(fixture.folder, 'new-feature.md'), 'utf8')).toBe('new content')
    } finally {
      await day?.close()
      await fixture.close()
    }
  }, 60_000)

  it('runs the documented upgrade route through the built positronic entry point: exit 75 during a run, applied after it', async () => {
    const scratch = await scratchInstall()
    let day: Awaited<ReturnType<typeof bootRun>> | undefined
    try {
      const routes = readmeRoutes(await readFile('SETUP.md', 'utf8'))
      scratch.execute(routes.find((route) => route.name === 'install')!.code)
      day = await bootRun(scratch.folder, scratch.home, 'q-built-run')
      const pinned = (await readConfig(scratch.folder)).runtime

      const route = routes.find((route) => route.name === 'upgrade')!.code
      let failure: { status?: number; stderr?: string } = {}
      try { scratch.execute(route) } catch (error) { failure = error as typeof failure }
      expect(failure.status).toBe(UPGRADE_DEFERRED)
      expect(failure.stderr).toContain('Upgrade deferred')
      expect(failure.stderr).toContain('q-built-run')
      expect((await readConfig(scratch.folder)).runtime).toBe(pinned)

      await day.log.append({ kind: 'run.ended', outcome: 'finished', at: day.now, origin: { kind: 'schedule' }, causedBy: null })
      await day.close()
      day = undefined
      const output = scratch.execute(route)
      expect(output).toContain('Upgrade applied')
    } finally {
      await day?.close()
      await scratch.close()
    }
  }, 300_000)
})
