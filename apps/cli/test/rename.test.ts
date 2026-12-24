import { spawnSync } from 'node:child_process'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { init } from '../src/install.js'
import { readConfig } from '../src/install-config.js'
import { installFixture } from './install-fixture.js'
import { hashes } from '../src/adoption-safety.js'
import { stateDir } from '../src/control.js'

async function setup() {
  const fixture = await installFixture()
  const { home, folder, run, pkg, root } = fixture
  const env = { HOME: home, XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, '.config'), PATH: root }
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await symlink(join(root, 'herdr'), join(home, '.local/bin/herdr'))
  await writeFile(join(root, 'herdr'), '', { mode: 0o755 })
  const answers = ['nova', folder, 'codex', '', 'night@23:00-07:00']
  const result = await init([], async () => answers.shift()!, home, (tool, args) => tool.endsWith('/node') ? 'v24.0.0' : run(tool, args), pkg, '24.0.0', env)
  expect(result.code, result.stdout + result.stderr).toBe(0)
  const link = join(home, '.local/bin/positronic')
  await mkdir(dirname(link), { recursive: true })
  await symlink((await readConfig(folder)).runtime!, link)
  const state = stateDir('nova', env, home)
  await mkdir(join(state, 'runs/past'), { recursive: true })
  await writeFile(join(state, 'runs/past/log.jsonl'), 'history\n')
  await writeFile(join(root, 'herdr'), `#!/bin/sh
echo '{"result":{"agents":[{"name":"nova","pane_id":"p1"},{"name":"nova-runner","pane_id":"p2"}]}}'
`, { mode: 0o755 })
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', resolve('apps/cli/src/bin.ts'), 'rename', ...args, '--folder', folder], { env, encoding: 'utf8' })
  return { ...fixture, cli, env, link, state }
}

test('rename --check describes the installed changes without writing', async () => {
  const { cli, home, folder, close } = await setup()
  try {
    const before = [await hashes(home), await hashes(folder)]
    const preview = cli('orbit', '--check')
    expect(preview.status, preview.stderr).toBe(0)
    for (const item of ['orbit-runner', 'instances.json', 'asking-orbit', 'roles-orbit', 'dev.positronic.orbit.night', 'state/positronic/orbit', 'releases', '.local/bin/positronic', 'CAPABILITIES.md']) expect(preview.stdout).toContain(item)
    expect([await hashes(home), await hashes(folder)]).toEqual(before)
  } finally { await close() }
}, 30000)
