import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { installFixture } from './install-fixture.js'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { upgrade } from '../src/upgrade.js'
import { reconcileJobs } from '../src/scheduler.js'

test('recall-on reruns keep identical real/dry refusal and never reset scope or calibrated seeds', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    config.recall = true
    config.seeds.rate = 8
    config.scope.recall = join(fixture.root, 'work-index')
    await writeConfig(config)
    const run = (program: string, args: string[]) => { if (program === 'memex') throw new Error('missing'); return fixture.run(program, args) }
    const dry = await init(['--force', '--dry-run'], fixture.ask(), fixture.home, run, fixture.pkg, '24.0.0', {})
    const real = await init(['--force'], fixture.ask(), fixture.home, run, fixture.pkg, '24.0.0', {})
    expect(real).toEqual(dry)
    expect(real.stderr).toContain('memex')
    expect((await readConfig(fixture.folder)).scope).toEqual(config.scope)
  } finally { await fixture.close() }
})

test('upgrade installs the new runtime and new files, shows changed files, and preserves edited content', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    await writeFile(join(fixture.folder, 'FIRST-WAKE.md'), 'personal instructions')
    await writeFile(join(fixture.pkg, 'package.json'), '{"version":"0.2.0"}')
    await writeFile(join(fixture.pkg, 'skeleton/new-feature.md'), 'new content')
    const preview = await upgrade(fixture.folder, fixture.home, {}, false, fixture.pkg, fixture.run)
    expect(preview.stdout).toContain('personal instructions')
    expect((await readConfig(fixture.folder)).runtime).toContain('/0.1.0/')
    await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)
    expect((await readConfig(fixture.folder)).runtime).toContain('/0.2.0/')
    expect(await readFile(join(fixture.folder, '.positronic-version'), 'utf8')).toBe('0.2.0\n')
    expect(await readFile(join(fixture.folder, 'FIRST-WAKE.md'), 'utf8')).toBe('personal instructions')
    expect(await readFile(join(fixture.folder, 'new-feature.md'), 'utf8')).toBe('new content')
  } finally { await fixture.close() }
}, 15000)

test('launchd checks for a loaded service before bootout, and another instance keeps its job', async () => {
  const fixture = await installFixture()
  try {
    const config = await (async () => { await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {}); return readConfig(fixture.folder) })()
    const directory = join(fixture.home, 'Library/LaunchAgents')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'dev.positronic.other.night.plist'), 'other instance')
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    const calls: string[][] = []
    const run = (program: string, args: string[]) => {
      calls.push([program, ...args])
      if (program === 'launchctl' && args[0] === 'print') throw new Error('Could not find service')
      return '{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}'
    }
    await reconcileJobs(config, fixture.home, 'darwin', '/stable/node', '/release/bin/positronic.mjs', run)
    expect(calls.some(args => args.includes('bootout'))).toBe(false)
    expect(calls.some(args => args.includes('bootstrap'))).toBe(true)
    config.lanes = []
    await reconcileJobs(config, fixture.home, 'darwin', '/stable/node', '/release/bin/positronic.mjs', run)
    expect(await readFile(join(directory, 'dev.positronic.other.night.plist'), 'utf8')).toBe('other instance')
  } finally { await fixture.close() }
})
