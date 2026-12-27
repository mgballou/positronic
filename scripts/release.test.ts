import { execFileSync } from 'node:child_process'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { releaseVersion } from './build-release.mjs'
import { nextCandidate, startRelease, tagGreenCommit } from './tag-release-candidate.mjs'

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
    for (const dir of ['', 'apps/cli', 'packages/deciding', 'packages/records', 'packages/store', 'packages/runtime', 'packages/locks', 'packages/hosts']) {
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
  const check = await readFile('.github/workflows/check.yml', 'utf8')
  const sharedJobs = 'uses: ./.github/workflows/check-jobs.yml'
  expect(check).toContain(sharedJobs)
  expect(workflow).toContain(sharedJobs)
  expect(workflow).toMatch(/^  release:\n {4}needs: \[check-jobs\]$/m)
  const steps = workflow.split(/\n      - /)
  const count = steps.filter(step => step.includes('numTodoTests'))
  expect(count).toHaveLength(1)
  expect(count[0]).toContain("if: ${{ !contains(github.ref_name, '-') }}")
  for (const kept of ['vitest run guard/level-1', 'run: pnpm build:release']) {
    const step = steps.find(candidate => candidate.includes(kept))
    expect(step, kept).toBeDefined()
    expect(step, kept).not.toContain('if:')
  }
  expect(workflow).toMatch(/\*-\*\) gh release create "\$RELEASE_TAG" dist\/\*\.tgz --verify-tag --generate-notes --prerelease/)
})

test('a green main check tags the next rc and dispatches the release workflow on it without a stored token', async () => {
  expect(nextCandidate(['v0.1.0-rc.3', 'v0.1.0-rc.11', 'v0.1.0-beta.2', 'v0.2.0-rc.50'], '0.1.0')).toBe('v0.1.0-rc.12')
  expect(nextCandidate([], '0.2.0')).toBe('v0.2.0-rc.1')
  const check = await readFile('.github/workflows/check.yml', 'utf8')
  const job = check.slice(check.indexOf('  release-candidate:'))
  expect(check).toContain('branches: [main]')
  expect(job).toContain('needs: [check]')
  expect(job).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'")
  expect(job).toContain('contents: write')
  expect(job).toContain('actions: write')
  expect(job).toContain('GH_TOKEN: ${{ github.token }}')
  expect(job).toContain('node scripts/tag-release-candidate.mjs')
  expect(check).not.toContain('RELEASE_TOKEN')
  // A tag pushed by hand still releases, and a dispatch on a branch releases nothing.
  const release = await readFile('.github/workflows/release.yml', 'utf8')
  expect(release).toMatch(/^on:\n {2}push:\n {4}tags: \['v\*'\]\n(?: {2}#.*\n)* {2}workflow_dispatch:$/m)
  expect(release).toContain("if: ${{ startsWith(github.ref, 'refs/tags/v') }}")
})

test('tagging takes the highest rc, keeps an existing tag, and never numbers older code above newer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-rc-tag-'))
  const repository = join(directory, 'repo'), remote = join(directory, 'remote.git')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const commit = (text: string) => {
    git(repository, 'commit', '--allow-empty', '-m', text)
    git(repository, 'push', 'origin', 'main')
    return git(repository, 'rev-parse', 'HEAD')
  }
  const tags = () => git(remote, 'tag', '--list').split(/\r?\n/).sort()
  try {
    await mkdir(repository)
    git(directory, 'init', '--bare', remote)
    git(repository, 'init', '-b', 'main')
    git(repository, 'remote', 'add', 'origin', remote)
    const prior = commit('prior release')
    git(repository, 'tag', '-a', 'v9.0.0-rc.8', prior, '-m', 'prior candidate')
    git(repository, 'push', 'origin', 'refs/tags/v9.0.0-rc.8')

    const first = commit('first merge'), second = commit('second merge')
    // The second merge's check ends first.
    expect(await tagGreenCommit({ sha: second, version: '9.0.0', cwd: repository })).toEqual({ tag: 'v9.0.0-rc.9', reason: 'tagged' })
    expect(await tagGreenCommit({ sha: first, version: '9.0.0', cwd: repository })).toEqual({ tag: null, reason: 'superseded' })
    expect(await tagGreenCommit({ sha: second, version: '9.0.0', cwd: repository })).toEqual({ tag: 'v9.0.0-rc.9', reason: 'already tagged' })
    expect(tags()).toEqual(['v9.0.0-rc.8', 'v9.0.0-rc.9'])
    expect(git(remote, 'rev-parse', 'v9.0.0-rc.9')).toBe(second)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('the release workflow is dispatched once per tag, and again only if nothing came of it', async () => {
  const fake = (releases: string[], statuses: string[], refusals = 0) => {
    const dispatched: string[][] = []
    const gh = (args: string[]): string => {
      if (args[0] === 'release') return JSON.stringify(releases.map(tagName => ({ tagName })))
      if (args[0] === 'run') return JSON.stringify(statuses.map(status => ({ status })))
      if (refusals-- > 0) throw new Error('No ref found')
      dispatched.push(args)
      return ''
    }
    return { gh, dispatched, pause: 1 }
  }
  const fresh = fake(['v9.0.0-rc.8'], [], 2)
  expect(await startRelease('v9.0.0-rc.9', fresh)).toBe('dispatched')
  expect(fresh.dispatched).toEqual([['workflow', 'run', 'release.yml', '--ref', 'v9.0.0-rc.9']])
  expect(await startRelease('v9.0.0-rc.9', fake(['v9.0.0-rc.9'], ['completed']))).toBe('released')
  expect(await startRelease('v9.0.0-rc.9', fake([], ['in_progress']))).toBe('running')
  expect(await startRelease('v9.0.0-rc.9', fake([], ['completed']))).toBe('dispatched')
  await expect(startRelease('v9.0.0-rc.9', fake([], [], 99))).rejects.toThrow('No ref found')
})
