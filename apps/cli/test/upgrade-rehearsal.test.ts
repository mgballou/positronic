import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import type { Command } from '../src/command.js'
import { doctor } from '../src/doctor.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { init } from '../src/install.js'
import { upgrade } from '../src/upgrade.js'
import { installFixture } from './install-fixture.js'

const owned = ['AGENTS.md', 'CLAUDE.md', 'README.md'] as const

test('an instance moves to a new release and back, and the red line doctor prints on the way back clears by its own command', async () => {
  const fixture = await installFixture()
  try {
    const { folder, home, pkg, run } = fixture
    await init([], fixture.ask(), home, run, pkg, '24.0.0', {})
    const old = await readConfig(folder)
    for (const name of owned) {
      await rm(join(folder, name), { force: true })
      await writeFile(join(folder, name), `my own ${name}\n`)
    }
    const link = join(home, '.local/bin/positronic')
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await symlink(old.runtime!, link)
    const manifest = join(pkg, 'package.json')
    const packaged = JSON.parse(await readFile(manifest, 'utf8')) as { version: string }

    await writeFile(manifest, JSON.stringify({ ...packaged, version: '0.2.0' }))
    expect((await upgrade(folder, home, {}, true, pkg, run)).code).toBe(0)
    const moved = (await readConfig(folder)).runtime!
    expect(moved).toContain('/releases/0.2.0/')
    expect(await readlink(link)).toBe(moved)
    expect((await doctor(folder, home, run, pkg, {})).stdout).not.toMatch(/^red /m)

    // Going back runs the old release's own `upgrade`. The first candidates move the config and the
    // version file but leave the command link, so `positronic` still runs the new release's doctor.
    await writeConfig({ ...await readConfig(folder), runtime: old.runtime! })
    await writeFile(join(folder, '.positronic-version'), `${packaged.version}\n`)
    const red = (await doctor(folder, home, run, pkg, {})).stdout.split('\n').filter(line => line.startsWith('red '))
    expect(red.map(line => line.split(':')[0])).toEqual(['red release link'])
    execFileSync('/bin/sh', ['-c', red[0]!.split('; fix: run ')[1]!], { env: { HOME: home, PATH: process.env['PATH'] } })

    expect(await readlink(link)).toBe(old.runtime)
    expect((await doctor(folder, home, run, pkg, {})).stdout).not.toMatch(/^red /m)
    for (const name of owned) expect(await readFile(join(folder, name), 'utf8')).toBe(`my own ${name}\n`)
  } finally { await fixture.close() }
}, 20_000)

test('an upgrade with the run pane down says the lanes are held, and says they are loaded once it answers', async () => {
  const fixture = await installFixture()
  try {
    const { folder, home, pkg, run } = fixture
    await init([], fixture.ask(), home, run, pkg, '24.0.0', {})
    await writeConfig({ ...await readConfig(folder), lanes: [{ name: 'night', at: '23:00', until: '07:00', on: true }] })
    const paneDown: Command = (program, args) => {
      if (program === 'herdr' && args.includes('get') && args.at(-1) === 'nova-runner') throw new Error('agent nova-runner not found')
      return run(program, args)
    }

    const held = await upgrade(folder, home, {}, true, pkg, paneDown)
    expect(held.stdout).toContain('Upgrade applied')
    expect(held.stdout).toContain('Lane jobs held; fix: start the run pane')

    expect((await upgrade(folder, home, {}, true, pkg, run)).stdout).toContain('Lane jobs loaded.')
  } finally { await fixture.close() }
}, 20_000)
