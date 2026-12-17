import { execFileSync } from 'node:child_process'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { releaseVersion } from './build-release.mjs'
import { nextCandidate, tagGreenCommit } from './tag-release-candidate.mjs'

test('dry release packs engine, CLI, skeleton and both plugins at one version', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-release-'))
  try {
    execFileSync('node', ['scripts/build-release.mjs'], { env: { ...process.env, RELEASE_TAG: 'v0.1.0' }, timeout: 60000 })
    execFileSync('tar', ['-xzf', 'dist/positronic-0.1.0.tgz', '-C', directory], { timeout: 10000 })
    const manifest = JSON.parse(await readFile(join(directory, 'package/package.json'), 'utf8'))
    expect(manifest.version).toBe('0.1.0')
    // the packed range is the CLI's own, and every bundle targets its floor.
    expect(manifest.engines).toEqual({ node: '>=24 <27' })
    const floor = /^>=(\d+) /.exec(manifest.engines.node)![1]
    const targets = [...(await readFile('scripts/build-release.mjs', 'utf8')).matchAll(/target: '([^']+)'/g)].map(match => match[1])
    expect(targets.length).toBeGreaterThan(0)
    expect(new Set(targets)).toEqual(new Set([`node${floor}`]))
    expect(await readFile(join(directory, 'package/LICENSE'), 'utf8')).toContain('Version 2.0, January 2004')
    expect(manifest.license).toBe('Apache-2.0')
    const tags = execFileSync('git', ['tag', '--points-at', 'HEAD'], { encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean)
    expect(manifest.stamp).toMatchObject({
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      branch: expect.any(String),
      dirty: expect.any(Boolean),
    })
    expect(tags.length ? tags : [null]).toContain(manifest.stamp.tag)
    for (const command of ['', 'init', 'doctor', 'start', 'upgrade', 'lane', 'schedule']) {
      expect(execFileSync('node', [join(directory, 'package/bin/positronic.mjs'), ...command ? [command] : [], '--help'], { encoding: 'utf8', timeout: 10000 })).toContain('usage: positronic')
    }
    for (const file of ['bin/positronic.mjs', 'engine/deciding.mjs', 'skeleton/README.md', 'skills/README.md']) expect(await readFile(join(directory, 'package', file), 'utf8')).not.toBe('')
    for (const channel of ['claude-plugin', 'agent-plugin']) {
      const manifestPath = channel === 'claude-plugin' ? './.claude-plugin/plugin.json' : './plugin.json'
      const plugin = JSON.parse(execFileSync('tar', ['-xOf', `dist/positronic-${channel}-0.1.0.tgz`, manifestPath], { encoding: 'utf8', timeout: 10000 }))
      expect(plugin.version).toBe(manifest.version)
      expect(execFileSync('tar', ['-xOf', `dist/positronic-${channel}-0.1.0.tgz`, './LICENSE'], { encoding: 'utf8', timeout: 10000 })).toContain('Version 2.0, January 2004')
      const skill = execFileSync('tar', ['-xOf', `dist/positronic-${channel}-0.1.0.tgz`, './skills/asking-positronic/SKILL.md'], { encoding: 'utf8', timeout: 10000 })
      expect(skill).toContain('name: asking-positronic')
      expect(skill).not.toContain('@NAME@')
    }
    expect(() => execFileSync('node', ['scripts/build-release.mjs'], { env: { ...process.env, RELEASE_TAG: 'v9.0.0' }, timeout: 10000, stdio: 'pipe' })).toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 90000)

test('a pre-release tag releases the workspace version with its label', () => {
  expect(releaseVersion('0.1.0', undefined)).toBe('0.1.0')
  expect(releaseVersion('0.1.0', 'v0.1.0')).toBe('0.1.0')
  expect(releaseVersion('0.1.0', 'v0.1.0-rc.1')).toBe('0.1.0-rc.1')
  expect(releaseVersion('0.1.0', 'v0.1.0-beta-1')).toBe('0.1.0-beta-1')
  expect(releaseVersion('0.1.0', 'v0.1.0-alpha-1.2-rc')).toBe('0.1.0-alpha-1.2-rc')
  expect(releaseVersion('0.1.0', 'v0.1.0-0')).toBe('0.1.0-0')
  expect(releaseVersion('0.1.0', 'v0.1.0-01a')).toBe('0.1.0-01a')
  for (const tag of ['v0.1.0-', 'v0.1.0-rc..1', 'v0.1.0-.beta', 'v0.1.0-beta.', 'v0.1.0-rc/1', 'v0.1.0-beta_1', 'v0.1.0-01', 'v0.1.1-rc.1', 'v0.1.0rc.1', 'v9.0.0']) {
    expect(() => releaseVersion('0.1.0', tag)).toThrow('Tag must match package version')
  }
})

test('a custom output folder on a clean tree stamps dirty false while a source edit stamps dirty true', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-release-stamp-'))
  const checkout = join(scratch, 'checkout')
  const archive = join(scratch, 'head.tar')
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv })
  try {
    await mkdir(checkout, { recursive: true })
    execFileSync('git', ['archive', '--format=tar', 'HEAD', '-o', archive], { encoding: 'utf8', env: gitEnv })
    execFileSync('tar', ['-xf', archive, '-C', checkout], { timeout: 10000 })
    await copyFile(resolve('scripts/build-release.mjs'), join(checkout, 'scripts/build-release.mjs'))
    for (const dir of ['', 'apps/cli', 'packages/deciding', 'packages/records', 'packages/store', 'packages/runtime', 'packages/locks']) {
      await symlink(resolve(dir, 'node_modules'), join(checkout, dir, 'node_modules'))
    }
    git(checkout, 'init', '-q', '-b', 'main')
    git(checkout, 'add', '.')
    git(checkout, 'commit', '-q', '-m', 'init')

    execFileSync(process.execPath, ['scripts/build-release.mjs', 'out-check'], { cwd: checkout, env: gitEnv, timeout: 60000 })
    const cleanStamp = JSON.parse(await readFile(join(checkout, 'out-check/package/package.json'), 'utf8')).stamp
    expect(cleanStamp.dirty).toBe(false)

    execFileSync(process.execPath, ['scripts/build-release.mjs', 'out-check'], { cwd: checkout, env: gitEnv, timeout: 60000 })
    const rebuildStamp = JSON.parse(await readFile(join(checkout, 'out-check/package/package.json'), 'utf8')).stamp
    expect(rebuildStamp.dirty).toBe(false)

    await appendFile(join(checkout, 'README.md'), '\nsource edit\n')
    execFileSync(process.execPath, ['scripts/build-release.mjs', 'out-check'], { cwd: checkout, env: gitEnv, timeout: 60000 })
    const dirtyStamp = JSON.parse(await readFile(join(checkout, 'out-check/package/package.json'), 'utf8')).stamp
    expect(dirtyStamp.dirty).toBe(true)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 90000)

test('a pre-release tag skips only the level-1 todo count and publishes a pre-release', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8')
  const steps = workflow.split(/\n      - /)
  const count = steps.filter(step => step.includes('numTodoTests'))
  expect(count).toHaveLength(1)
  expect(count[0]).toContain("if: ${{ !contains(github.ref_name, '-') }}")
  for (const kept of ['vitest run guard/level-1', 'run: pnpm check', 'run: pnpm build:release']) {
    const step = steps.find(candidate => candidate.includes(kept))
    expect(step, kept).toBeDefined()
    expect(step, kept).not.toContain('if:')
  }
  expect(workflow).toMatch(/\*-\*\) gh release create "\$RELEASE_TAG" dist\/\*\.tgz --verify-tag --generate-notes --prerelease/)
})

test('green main checks allocate the next rc tag and start the release workflow with a PAT', async () => {
  expect(nextCandidate(['v0.1.0-rc.3', 'v0.1.0-rc.11', 'v0.1.0-beta.2', 'v0.2.0-rc.50'], '0.1.0')).toBe('v0.1.0-rc.12')
  const workflow = await readFile('.github/workflows/check.yml', 'utf8')
  expect(workflow).toContain('branches: [main]')
  expect(workflow).toContain('needs: [check]')
  expect(workflow).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'")
  expect(workflow).toContain('token: ${{ secrets.RELEASE_TOKEN }}')
  expect(workflow).toContain('Set the RELEASE_TOKEN Actions secret before merging.')
  expect(workflow).toContain('node scripts/tag-release-candidate.mjs')
  expect(workflow).toContain('A PAT push triggers release.yml; pushes authenticated with GITHUB_TOKEN do not.')
})

test('tagging a green commit uses the highest rc and skips a commit that already has a tag', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-rc-tag-'))
  const repository = join(directory, 'repo'), remote = join(directory, 'remote.git')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
  try {
    await mkdir(repository)
    git(directory, 'init', '--bare', remote)
    git(repository, 'init', '-b', 'main')
    await writeFile(join(repository, 'README.md'), 'prior commit\n')
    git(repository, 'add', 'README.md')
    git(repository, 'commit', '-m', 'prior release')
    git(repository, 'remote', 'add', 'origin', remote)
    git(repository, 'push', '-u', 'origin', 'main')
    const prior = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'tag', '-a', 'v9.0.0-rc.8', prior, '-m', 'prior candidate')
    git(repository, 'push', 'origin', 'refs/tags/v9.0.0-rc.8')
    await writeFile(join(repository, 'README.md'), 'green commit\n')
    git(repository, 'commit', '-am', 'green main')
    git(repository, 'push', 'origin', 'main')
    const sha = git(repository, 'rev-parse', 'HEAD')

    expect(await tagGreenCommit({ sha, version: '9.0.0', cwd: repository })).toEqual({ tag: 'v9.0.0-rc.9', skipped: false })
    expect(git(remote, 'tag', '--list', 'v9.0.0-rc.*').split(/\r?\n/).sort()).toEqual(['v9.0.0-rc.8', 'v9.0.0-rc.9'])
    expect((await tagGreenCommit({ sha, version: '9.0.0', cwd: repository })).skipped).toBe(true)
    expect(git(remote, 'tag', '--list', 'v9.0.0-rc.*').split(/\r?\n/)).toHaveLength(2)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
