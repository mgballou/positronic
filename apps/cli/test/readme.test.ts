import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
  expect(setup).toContain('gh release list --repo mgballou/positronic --exclude-drafts --limit 1')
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

// A gh stand-in that, like GitHub for a caller with push access, lists a newer draft
// first unless asked to exclude drafts. It answers only the two calls the lookups make.
const fakeGh = `#!/usr/bin/env node
const args = process.argv.slice(2)
const releases = [
  { tagName: 'v0.2.0', isDraft: true, assets: [] },
  { tagName: 'v0.1.0-rc.3', isDraft: false, assets: ['positronic-0.1.0-rc.3.tgz'] },
  { tagName: 'v0.1.0-rc.2', isDraft: false, assets: ['positronic-0.1.0-rc.2.tgz'] },
]
const flag = name => args.includes(name)
const value = name => args[args.indexOf(name) + 1]
if (args[0] === 'release' && args[1] === 'list') {
  if (value('--jq') !== '.[0].tagName | sub("^v"; "")') throw new Error('unstubbed jq: ' + value('--jq'))
  const shown = releases.filter(release => !(flag('--exclude-drafts') && release.isDraft)).slice(0, Number(value('--limit')))
  console.log((shown[0]?.tagName ?? '').replace(/^v/, ''))
} else if (args[0] === 'release' && args[1] === 'view') {
  const release = releases.find(candidate => candidate.tagName === args[2])
  if (!release) { console.error('release not found'); process.exit(1) }
  if (value('--jq') !== '.assets[].name') throw new Error('unstubbed jq: ' + value('--jq'))
  for (const asset of release.assets) console.log(asset)
} else throw new Error('unstubbed gh call: ' + args.join(' '))
`

async function runLookup(script: string): Promise<{ stdout: string; version: string }> {
  const root = await mkdtemp(join(tmpdir(), 'positronic-release-lookup-'))
  try {
    await writeFile(join(root, 'gh'), fakeGh)
    await chmod(join(root, 'gh'), 0o755)
    const env = { PATH: `${root}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, LANG: 'en_US.UTF-8' }
    const stdout = execFileSync('bash', ['-euo', 'pipefail', '-c', `${script}\nprintf 'VERSION=%s\\n' "$POSITRONIC_VERSION"`], { env, encoding: 'utf8', timeout: 30000 })
    return { stdout, version: /^VERSION=(.*)$/m.exec(stdout)![1]! }
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('SETUP.md and the clean-install workflow select the newest published release when a newer draft exists', async () => {
  const setup = await readFile('SETUP.md', 'utf8')
  const guide = /```sh\n(export POSITRONIC_VERSION=\$\(gh release list[\s\S]*?)```/.exec(setup)
  expect(guide, 'SETUP.md release lookup block').not.toBeNull()
  const workflow = await readFile('.github/workflows/clean-install.yml', 'utf8')
  const ci = /^ *(export POSITRONIC_VERSION=\$\(gh release list[^\n]*\n *test -n[^\n]*\n *gh release view[^\n]*\n)/m.exec(workflow)
  expect(ci, 'workflow release lookup lines').not.toBeNull()
  for (const [name, script] of [['SETUP.md', guide![1]!], ['clean-install.yml', ci![1]!.replace(/^ +/gm, '')]] as const) {
    const { stdout, version } = await runLookup(script)
    expect(version, `${name}: selected version`).toBe('0.1.0-rc.3')
    expect(stdout, `${name}: listed package`).toContain('positronic-0.1.0-rc.3.tgz')
  }
})
