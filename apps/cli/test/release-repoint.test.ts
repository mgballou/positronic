import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { schedule } from '../src/schedule-command.js'
import { upgrade } from '../src/upgrade.js'
import { releaseLinkTarget, repointReleaseLink } from '../src/release-link.js'
import { jobDirectory } from '../src/scheduler-files.js'
import { installFixture } from './install-fixture.js'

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
    const directory = jobDirectory(fixture.home, 'linux')
    for (const lane of updated.lanes) {
      const service = await readFile(join(directory, `dev.positronic.nova.${lane.name}.service`), 'utf8')
      expect(service).toContain(`"${updated.runtime}"`)
    }
    expect(fixture.calls).toContainEqual(['systemctl', '--user', 'daemon-reload'])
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
