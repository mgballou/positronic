import { execFileSync } from 'node:child_process'
import { readFile, readlink, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { init } from '../src/install.js'
import { doctor } from '../src/doctor.js'
import { upgrade } from '../src/upgrade.js'
import { writeCapabilities } from '../src/capabilities.js'
import { writeSkills } from '../src/skills.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { sharedLane } from './conflicts/shared-provider.js'
import { installFixture } from './install-fixture.js'
import { jobDirectory, jobFiles } from '../src/scheduler-files.js'

for (const route of ['release', 'dry then release', 'development', 'rerun', 'upgrade'] as const) {
  // Full-suite work can contend with other fixture-heavy files, so allow the route to finish under load.
  test(`documented ${route} route ends with doctor green`, async () => {
    const fixture = await installFixture()
    try {
      const { home, folder, pkg, run, ask } = fixture
      if (route === 'dry then release') expect((await init(['--dry-run'], ask(), home, run, pkg, '24.0.0', {})).code).toBe(0)
      const flags = route === 'development' ? ['--from', join(pkg, 'skeleton')] : []
      const result = await init(flags, ask(), home, run, pkg, '24.0.0', {})
      expect(result.stderr).not.toContain('Error')
      expect(result.code).toBe(0)
      if (route === 'rerun') expect((await init(['--force'], ask(), home, run, pkg, '24.0.0', {})).code).toBe(0)
      if (route === 'upgrade') expect((await upgrade(folder, home, {}, true, pkg, run)).code).toBe(0)
      expect(await doctor(folder, home, run, pkg, {})).toMatchObject({ code: 0, stderr: '' })
    } finally { await fixture.close() }
  }, 20_000)
}

const bareRepair = /(?:^|[\s:`'"])positronic(?=\s)/

test('doctor repair templates never use a bare Positronic command', async () => {
  // Read the templates as well as printed output so branches that need another platform or
  // mutually exclusive failures still get checked.
  for (const file of ['doctor.ts', 'doctor-lane-state.ts', 'doctor-build-age.ts']) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8')
    for (const line of source.split('\n').filter(line => !/^\s*(?:\/\/|\/\*|\*)/.test(line))) {
      const template = line.replace("'positronic on PATH'", '').replace("'positronic is not on PATH,", "'")
      expect(template, file).not.toMatch(bareRepair)
    }
  }
})

test('scheduler repair templates never use a bare Positronic command', async () => {
  for (const file of ['scheduler.ts', 'schedule-command.ts', 'schedule-stage.ts', 'rename.ts', 'windowed-run.ts']) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8')
    for (const line of source.split('\n').filter(line => !/^\s*(?:\/\/|\/\*|\*)/.test(line))) {
      expect(line, file).not.toMatch(/(?:run|repeat|then|with|use) positronic /i)
    }
  }
})

test('every doctor repair line names a fix without a bare Positronic command', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    await writeFile(join(fixture.folder, '.positronic-version'), 'stale')
    await rm(join(fixture.home, '.agents/skills/asking-nova/SKILL.md'))
    const result = await doctor(fixture.folder, fixture.home, () => { throw new Error('offline') }, fixture.pkg, {})
    expect(result.code).toBe(1)
    for (const line of result.stdout.split('\n').filter(line => /^(red|warn) /.test(line))) {
      expect(line).toContain('fix:')
      expect(line.split('; fix: ')[1]).not.toMatch(bareRepair)
    }
  } finally { await fixture.close() }
})

test('a pasted chat repair uses the configured binary even with an older command on PATH', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    const runtime = join(fixture.root, "release's bin", 'positronic.mjs')
    const oldBin = join(fixture.root, 'old-bin')
    await mkdir(dirname(runtime))
    await mkdir(oldBin)
    await writeFile(runtime, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 })
    await writeFile(join(oldBin, 'positronic'), '#!/bin/sh\nexit 91\n', { mode: 0o700 })
    await writeConfig({ ...config, runtime })
    const result = await doctor(fixture.folder, fixture.home, () => { throw new Error('offline') }, fixture.pkg, {})
    const line = result.stdout.split('\n').find(line => line.startsWith('red chat:'))
    const repair = line?.split('; fix: run ')[1]
    expect(repair).toBeTruthy()
    const output = execFileSync('/bin/sh', ['-c', repair!], {
      env: { HOME: fixture.home, PATH: [oldBin, process.env.PATH].join(delimiter) },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(output.split('\n')).toEqual(['start', '--folder', fixture.folder, ''])
  } finally { await fixture.close() }
})

test('the command in docs/asking.md upgrades from the configured release even with an older command on PATH', async () => {
  const fixture = await installFixture({ home: 'home with spaces' })
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const { runtime } = await readConfig(fixture.folder)
    const oldBin = join(fixture.root, 'old-bin')
    await mkdir(oldBin)
    await writeFile(runtime!, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 })
    await writeFile(join(oldBin, 'positronic'), '#!/bin/sh\nexit 91\n', { mode: 0o700 })
    const doc = await readFile(new URL('../../../docs/asking.md', import.meta.url), 'utf8')
    const block = /## Installing the skill again\n[\s\S]*?```sh\n([\s\S]*?)```/.exec(doc)?.[1]
    expect(block).toBeTruthy()
    const output = execFileSync('/bin/sh', ['-eu', '-c', block!], {
      env: { HOME: fixture.home, INSTANCE_FOLDER: fixture.folder, PATH: [oldBin, dirname(process.execPath), process.env.PATH].join(delimiter) },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(output.split('\n')).toEqual(['upgrade', '--folder', fixture.folder, '--apply', ''])
  } finally { await fixture.close() }
})

test('doctor checks agy launch mode when an agy route has no saved auto mode', async () => {
  const { home, folder, pkg, run, ask, close } = await installFixture()
  try {
    await init([], ask(), home, run, pkg, '24.0.0', {})
    const config = await readConfig(folder)
    await writeConfig({ ...config, taskAgents: { default: { kind: 'agy' }, byClass: {} } })
    const dir = join(home, '.gemini', 'antigravity-cli')
    const check = async () => expect((await doctor(folder, home, run, pkg, {})).stdout).toContain('green agy launch mode')

    await check()
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ agentMode: '' }))
    await check()
  } finally { await close() }
})

test('a lane no other instance shares needs no spend record, and doctor succeeds with harness-home roots', async () => {
  const fixture = await installFixture()
  try {
    const { home, folder, pkg, run, ask } = fixture
    await init([], ask(), home, run, pkg, '24.0.0', {})
    const config = await readConfig(folder)
    const alone = { ...config, integrations: [sharedLane('work', join(home, 'solo-claude'), Date.now())] }
    await writeConfig(alone)
    await writeSkills(alone, home, {}, pkg)
    await writeCapabilities(alone, home, {})
    const result = await doctor(folder, home, run, pkg, { PATH: dirname(alone.runtime!) })
    expect(result).toMatchObject({ code: 0, stderr: '' })
    expect(result.stdout).toContain('green lane spend')
    expect(result.stdout).not.toContain('warn legacy harness roots:')
  } finally { await fixture.close() }
})

test('doctor reports a lane release and bin link that differ from config.runtime', async () => {
  const fixture = await installFixture()
  try {
    const { home, folder, pkg, run, ask } = fixture
    await init([], ask(), home, run, pkg, '24.0.0', {})
    const config = await readConfig(folder)
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeConfig(config)
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(home, platform)
    await mkdir(directory, { recursive: true })
    const files = jobFiles(config, config.lanes[0]!, process.execPath, '/old/releases/0.1.0/bin/positronic.mjs', platform)
    for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text)
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await symlink(join(home, '.local/share/positronic/nova/releases/0.0.9/bin/positronic.mjs'), join(home, '.local/bin/positronic'))

    const result = await doctor(folder, home, run, pkg, {})
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('red lane jobs: Error:')
    expect(result.stdout).toContain('runs release /old/releases/0.1.0/bin/positronic.mjs')
    expect(result.stdout).toContain('red release link: Error: ~/.local/bin/positronic points to release')
    expect(result.stdout).toContain(`fix: run '${config.runtime}' upgrade --folder '${folder}' --apply\n`)
  } finally { await fixture.close() }
})

test('doctor gives recovery guidance when the configured binary is missing but its manifest remains', async () => {
  const fixture = await installFixture()
  try {
    const { home, folder, pkg, run, ask } = fixture
    await init([], ask(), home, run, pkg, '24.0.0', {})
    const config = await readConfig(folder)
    const runtime = config.runtime!
    const other = join(fixture.root, 'other-release')
    await mkdir(other)
    await writeFile(join(other, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    await rm(runtime)
    await rm(join(home, '.agents/skills/asking-nova/SKILL.md'))
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeConfig(config)
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(home, platform)
    await mkdir(directory, { recursive: true })
    const stale = join(dirname(runtime), '../../0.0.1/bin/positronic.mjs')
    for (const [name, text] of Object.entries(jobFiles(config, config.lanes[0]!, process.execPath, stale, platform))) {
      await writeFile(join(directory, name), text)
    }
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await symlink(stale, join(home, '.local/bin/positronic'))

    const recovery = `restore the configured release binary at '${runtime}' or explicitly select the intended release and run its upgrade with --folder '${folder}' --apply`
    const checkRecovery = (stdout: string, check: string) => {
      const line = stdout.split('\n').find(line => /^(red|warn) /.test(line) && line.includes(` ${check}:`))
      expect(line, check).toContain(`fix: ${recovery}`)
      expect(line).not.toMatch(bareRepair)
    }
    const result = await doctor(folder, home, run, other, {})
    for (const check of ['asking skills', 'lane jobs', 'release link', 'release']) checkRecovery(result.stdout, check)
    expect(result.stdout).toContain('red release: Error: configured release binary is missing or not executable')
    expect(result.stdout).toContain('green stamp')

    await writeFile(join(folder, '.positronic-version'), '0.0.2\n')
    const mismatch = await doctor(folder, home, run, other, {})
    checkRecovery(mismatch.stdout, 'release')
  } finally { await fixture.close() }
})

const releaseLine = (stdout: string): string | undefined => stdout.split('\n').find(line => /^\w+ release link(:|$)/.test(line))

/** An initialized instance with `~/.local/bin` ready for a test to put something at the command link. */
async function commandLinkFixture() {
  const fixture = await installFixture({ home: 'home with spaces' })
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  await mkdir(join(fixture.home, '.local/bin'), { recursive: true })
  const config = await readConfig(fixture.folder)
  return { fixture, config, link: join(fixture.home, '.local/bin/positronic') }
}

test('doctor only warns about a command link into another instance, which upgrade leaves alone', async () => {
  const { fixture, link } = await commandLinkFixture()
  try {
    const other = join(fixture.home, '.local/share/positronic/vega/releases/0.1.0/bin/positronic.mjs')
    await mkdir(dirname(other), { recursive: true })
    await writeFile(other, '')
    await symlink(other, link)
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(releaseLine(result.stdout)).toBe(`warn release link: ~/.local/bin/positronic points into instance vega's releases; one command serves every instance, so upgrade leaves it alone; fix: nothing to do while you use that instance`)
    expect(result.code, result.stdout).toBe(0)
  } finally { await fixture.close() }
})

test('doctor only warns about a regular file at the command link, which upgrade leaves alone', async () => {
  const { fixture, link } = await commandLinkFixture()
  try {
    await writeFile(link, '#!/bin/sh\n')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(releaseLine(result.stdout)).toBe('warn release link: ~/.local/bin/positronic is a regular file, so upgrade leaves it alone; fix: nothing to do if you put it there; otherwise remove ~/.local/bin/positronic')
    expect(result.code, result.stdout).toBe(0)
  } finally { await fixture.close() }
})

test('doctor says when the command link leads nowhere outside this instance', async () => {
  const { fixture, link } = await commandLinkFixture()
  try {
    const gone = join(fixture.home, '.local/share/positronic/vega/releases/0.1.0/bin/positronic.mjs')
    await symlink(gone, link)
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(releaseLine(result.stdout)).toBe(`warn release link: ~/.local/bin/positronic points to ${gone}, which does not exist; fix: remove ~/.local/bin/positronic`)
    expect(result.code, result.stdout).toBe(0)
  } finally { await fixture.close() }
})

test('doctor run from another release warns instead of offering an upgrade that would move the instance', async () => {
  const { fixture, config } = await commandLinkFixture()
  try {
    const other = join(fixture.root, 'other-release')
    await mkdir(other, { recursive: true })
    await writeFile(join(other, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    const version = (await readFile(join(fixture.folder, '.positronic-version'), 'utf8')).trim()
    const result = await doctor(fixture.folder, fixture.home, fixture.run, other, {})
    expect(result.stdout.split('\n').find(line => / release:/.test(line))).toBe(`warn release: this doctor is release 0.0.1, but the instance runs ${version}; fix: run '${config.runtime}' doctor --folder '${fixture.folder}'`)
  } finally { await fixture.close() }
})

test('doctor names the configured release when the folder version differs from it', async () => {
  const { fixture, config } = await commandLinkFixture()
  try {
    await writeFile(join(fixture.folder, '.positronic-version'), '0.0.1\n')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout.split('\n').find(line => / release:/.test(line))).toContain(`red release: Error: engine and skeleton version differ; fix: run '${config.runtime}' upgrade --folder '${fixture.folder}' --apply`)
    expect((await upgrade(fixture.folder, fixture.home, {}, true, join(dirname(config.runtime!), '..'), fixture.run)).code).toBe(0)
    const green = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(green.stdout).toContain('green release\n')
  } finally { await fixture.close() }
})

test('doctor reads a command link to the release\'s own bin/positronic as current', async () => {
  const { fixture, config, link } = await commandLinkFixture()
  try {
    await symlink(join(dirname(config.runtime!), 'positronic'), link)
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(releaseLine(result.stdout)).toBe('green release link')
  } finally { await fixture.close() }
})

test('the fix on a red release link clears it', async () => {
  const { fixture, config, link } = await commandLinkFixture()
  try {
    await symlink(join(fixture.home, '.local/share/positronic/nova/releases/0.0.9/bin/positronic.mjs'), link)
    const red = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(releaseLine(red.stdout)).toContain(`red release link: Error: ~/.local/bin/positronic points to release`)
    // A bare `positronic` may resolve through the stale link, so the line names the configured release.
    // Run it as a person would paste it: an old release's own `upgrade` does not move the link.
    const fix = releaseLine(red.stdout)!.split('; fix: run ')[1]!
    execFileSync('/bin/sh', ['-c', fix], { env: { HOME: fixture.home, PATH: process.env['PATH'] } })
    expect(await readlink(link)).toBe(config.runtime)
    expect(releaseLine((await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})).stdout)).toBe('green release link')
  } finally { await fixture.close() }
})
