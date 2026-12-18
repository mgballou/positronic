import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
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

test('every red doctor line names its fix', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    await writeFile(join(fixture.folder, '.positronic-version'), 'stale')
    await rm(join(fixture.home, '.agents/skills/asking-nova/SKILL.md'))
    const result = await doctor(fixture.folder, fixture.home, () => { throw new Error('offline') }, fixture.pkg, {})
    expect(result.code).toBe(1)
    for (const line of result.stdout.split('\n').filter(line => line.startsWith('red'))) expect(line).toContain('fix:')
  } finally { await fixture.close() }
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
    await symlink('/old/releases/0.1.0/bin/positronic.mjs', join(home, '.local/bin/positronic'))

    const result = await doctor(folder, home, run, pkg, {})
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('red lane jobs: Error:')
    expect(result.stdout).toContain('runs release /old/releases/0.1.0/bin/positronic.mjs')
    expect(result.stdout).toContain('red release link: Error: ~/.local/bin/positronic points to release')
  } finally { await fixture.close() }
})
