import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { readmeRoutes } from './readme-routes.js'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'
import { readConfig, writeConfig } from '../src/install-config.js'

afterAll(closeScratchRelease)

test('SETUP.md install commands and output predictions run against the actual release', async () => {
  const routes = readmeRoutes(await readFile('SETUP.md', 'utf8'))
  expect(routes.map(route => route.name)).toEqual(['download', 'install', 'dry-run', 'start', 'lane-on', 'lane-off', 'schedule', 'upgrade', 'rerun', 'development'])
  const install = routes.find(route => route.name === 'install')!
  for (const route of routes) {
    const scratch = await scratchInstall()
    try {
      if (route.needsInstall) scratch.execute(install.code)
      if (route.laneConfigured) {
        const config = await readConfig(scratch.folder)
        config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: false }]
        await writeConfig(config)
      }
      const output = scratch.execute(route.code)
      for (const expected of route.expected) expect(output, `${route.name}: ${expected}`).toContain(expected)
      expect(output).not.toMatch(/^red /m)
      if (route.name === 'download') {
        const log = await readFile(scratch.env['POSITRONIC_TEST_LOG']!, 'utf8')
        expect(log).toContain('"release","download"')
        expect(log).not.toContain('"clone"')
      }
    } finally { await scratch.close() }
  }
}, 720000)

test('SETUP.md dry-run refuses a nonempty instance folder', async () => {
  const routes = readmeRoutes(await readFile('SETUP.md', 'utf8'))
  const dryRun = routes.find(route => route.name === 'dry-run')!
  const scratch = await scratchInstall()
  try {
    await mkdir(scratch.folder, { recursive: true })
    await writeFile(join(scratch.folder, 'keep.txt'), 'existing content\n')
    await expect(Promise.resolve().then(() => scratch.execute(dryRun.code)))
      .rejects.toThrow('Folder is not empty; fix: choose an empty folder or use --force for this instance')
  } finally { await scratch.close() }
})

test('clean-install workflow and SETUP.md release lookup use the published release', async () => {
  const setup = await readFile('SETUP.md', 'utf8')
  expect(setup).toContain('gh release list --repo mgballou/positronic --limit 1')
  expect(setup).not.toContain('export POSITRONIC_VERSION=0.1.0')
  expect(setup).toContain('--clobber')

  const workflow = await readFile('.github/workflows/clean-install.yml', 'utf8')
  expect(workflow).toContain('workflow_dispatch:')
  expect(workflow).toContain('runs-on: ubuntu-latest')
  expect(workflow).not.toContain('build-release.mjs')
  expect(workflow).not.toContain('pnpm')
  expect(workflow).toContain('SETUP.md')
  expect(workflow).toContain('positronic doctor')
  expect(workflow).toContain('first-wake.json')
  for (const tool of ['herdr', 'claude', 'systemctl', 'loginctl']) expect(workflow).toContain(tool)
})
