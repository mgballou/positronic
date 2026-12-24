import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { schedule } from '../src/schedule-command.js'
import { upgrade } from '../src/upgrade.js'
import { releaseLinkTarget, repointReleaseLink } from '../src/release-link.js'
import { jobDirectory } from '../src/scheduler-files.js'
import { installFixture } from './install-fixture.js'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'
import { readmeRoutes } from './readme-routes.js'

afterAll(closeScratchRelease)

test('upgrade repoints config, the owned bin link and every enabled lane unit, then reloads systemd', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }, { name: 'day', at: '07:00', until: '19:00', on: true }]
    await writeConfig(config)
    await schedule(config, fixture.home, fixture.run, fixture.pkg)
    await mkdir(join(fixture.home, '.local/bin'), { recursive: true })
    await symlink(config.runtime!, join(fixture.home, '.local/bin/positronic'))

    const manifest = JSON.parse(await readFile(join(fixture.pkg, 'package.json'), 'utf8')) as { version: string }
    manifest.version = '0.2.0'
    await writeFile(join(fixture.pkg, 'package.json'), JSON.stringify(manifest))
    fixture.calls.length = 0
    const result = await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)

    const updated = await readConfig(fixture.folder)
    expect(updated.runtime).toContain('/releases/0.2.0/bin/positronic.mjs')
    expect((await releaseLinkTarget(fixture.home))).toEqual({ kind: 'symlink', target: updated.runtime })
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(fixture.home, platform)
    const extension = platform === 'darwin' ? 'plist' : 'service'
    for (const lane of updated.lanes) {
      const service = await readFile(join(directory, `dev.positronic.nova.${lane.name}.${extension}`), 'utf8')
      expect(service).toContain(updated.runtime!)
    }
    if (platform === 'linux') expect(fixture.calls).toContainEqual(['systemctl', '--user', 'daemon-reload'])
    else expect(fixture.calls.some(call => call[0] === 'launchctl' && call[1] === 'bootstrap')).toBe(true)
    expect(result.stdout).toContain('Updated ~/.local/bin/positronic')
  } finally { await fixture.close() }
})

test('upgrade leaves an absent link, a regular file and a foreign symlink alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-link-'))
  try {
    const home = join(root, 'home')
    const runtime = join(home, '.local/share/positronic/nova/releases/1/bin/positronic.mjs')
    expect(await repointReleaseLink(home, 'nova', runtime)).toBe('absent')
    await mkdir(join(home, '.local/bin'), { recursive: true })
    const link = join(home, '.local/bin/positronic')
    await writeFile(link, 'keep')
    expect(await repointReleaseLink(home, 'nova', runtime)).toBe('regular-file')
    expect(await readFile(link, 'utf8')).toBe('keep')
    await rm(link)
    await symlink(join(root, 'other/positronic.mjs'), link)
    expect(await repointReleaseLink(home, 'nova', runtime)).toBe('foreign')
    expect((await releaseLinkTarget(home)).target).toBe(join(root, 'other/positronic.mjs'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test.skipIf(process.platform !== 'linux')('the packaged CLI upgrade repoints an old link and lane unit in a scratch HOME', async () => {
  const scratch = await scratchInstall()
  try {
    const routes = readmeRoutes(await readFile('SETUP.md', 'utf8'))
    scratch.execute(routes.find(route => route.name === 'install')!.code)
    const config = await readConfig(scratch.folder)
    const version = (JSON.parse(await readFile('package.json', 'utf8')) as { version: string }).version
    const current = join(scratch.home, '.local/share/positronic/nova/releases', version, 'bin/positronic.mjs')
    const old = join(scratch.home, '.local/share/positronic/nova/releases/0.0.0/bin/positronic.mjs')
    config.runtime = old
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeConfig(config)
    scratch.execute('positronic schedule --folder "$INSTANCE_FOLDER"')

    const link = join(scratch.home, '.local/bin/positronic')
    await mkdir(join(scratch.home, '.local/bin'), { recursive: true })
    await rm(link, { force: true })
    await symlink(old, link)
    const output = scratch.execute('positronic upgrade --folder "$INSTANCE_FOLDER" --apply')

    const updated = await readConfig(scratch.folder)
    expect(updated.runtime).toBe(current)
    expect(await readlink(link)).toBe(current)
    const service = await readFile(join(jobDirectory(scratch.home, 'linux'), 'dev.positronic.nova.night.service'), 'utf8')
    expect(service).toContain(`"${current}"`)
    expect(output).toContain('Updated ~/.local/bin/positronic')
    const calls = (await readFile(scratch.env['POSITRONIC_TEST_LOG']!, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { tool: string; args: string[] })
    expect(calls.some(call => call.tool === 'systemctl' && call.args.join(' ') === '--user daemon-reload')).toBe(true)
  } finally { await scratch.close() }
}, 720_000)
