import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { doctor } from '../src/doctor.js'
import { readConfig } from '../src/install-config.js'
import { init } from '../src/install.js'
import { command } from '../src/command.js'
import type { Command } from '../src/command.js'
import { installFixture } from './install-fixture.js'

// A real scratch checkout stands in for the one a development build came from. Its global and
// system git config are cut off, so no signing agent or hook of this machine takes part.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv }).trim()

let scratch = ''
let source = ''
let older = ''
let head = ''
let side = ''

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-build-age-'))
  source = join(scratch, 'positronic checkout')
  git(scratch, 'init', '-q', '-b', 'main', source)
  for (const name of ['one', 'two']) {
    await writeFile(join(source, `${name}.txt`), name)
    git(source, 'add', `${name}.txt`)
    git(source, 'commit', '-q', '-m', name)
  }
  head = git(source, 'rev-parse', 'HEAD')
  older = git(source, 'rev-parse', 'HEAD~1')
  // A feature branch's commit: under squash merges it never becomes an ancestor of main.
  git(source, 'switch', '-q', '-c', 'feat/side', older)
  await writeFile(join(source, 'side.txt'), 'side')
  git(source, 'add', 'side.txt')
  git(source, 'commit', '-q', '-m', 'side')
  side = git(source, 'rev-parse', 'HEAD')
  git(source, 'switch', '-q', 'main')
  // origin/main is whatever the checkout last fetched; doctor never fetches.
  git(source, 'update-ref', 'refs/remotes/origin/main', head)
})

afterAll(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }) })

type Stamp = { commit: string; branch: string; dirty: boolean; tag: string | null }

/** An initialized instance whose runtime carries `stamp`; git against the scratch checkout runs for real. */
async function stamped(stamp: Stamp) {
  const fixture = await installFixture({ stamp })
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  const gitCalls: string[][] = []
  const run: Command = (program, args, cwd) => {
    if (program === 'git' && args[0] === '-C') { gitCalls.push(args); return command(program, args, cwd, gitEnv) }
    return fixture.run(program, args, cwd)
  }
  return { fixture, run, gitCalls }
}

const word = (checkout: string, path = '') => checkout === '<checkout>' ? `${checkout}${path}` : `'${checkout}${path}'`
const rebuild = (checkout: string, folder: string) => `git -C ${word(checkout)} switch main && git -C ${word(checkout)} pull --ff-only && node ${word(checkout, '/scripts/build-release.mjs')} && node ${word(checkout, '/dist/package/bin/positronic.mjs')} upgrade --folder ${word(folder)} --apply`

test('doctor refuses a development build of main that main has since moved past', async () => {
  const { fixture, run } = await stamped({ commit: older, branch: 'main', dirty: false, tag: null })
  try {
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1', POSITRONIC_DEV_SOURCE: source })
    expect(result.stdout).toContain('green stamp')
    expect(result.stdout).toContain(`red build age: Error: development build of main at ${older.slice(0, 12)} is 1 commit behind origin/main in ${source}: the night would run logic that main replaced; fix: ${rebuild(source, fixture.folder)}\n`)
    expect(result.code).toBe(1)
  } finally { await fixture.close() }
})

test('doctor refuses a development build from a feature branch, with or without its checkout', async () => {
  const { fixture, run } = await stamped({ commit: side, branch: 'feat/side', dirty: false, tag: null })
  try {
    const named = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1', POSITRONIC_DEV_SOURCE: source })
    expect(named.stdout).toContain(`red build age: Error: development build from branch feat/side at ${side.slice(0, 12)}, not main: the night would run code no pull request has landed; fix: ${rebuild(source, fixture.folder)}\n`)
    expect(named.code).toBe(1)
    const unnamed = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1' })
    expect(unnamed.stdout).toContain(`red build age: Error: development build from branch feat/side at ${side.slice(0, 12)}, not main: the night would run code no pull request has landed; fix: ${rebuild('<checkout>', fixture.folder)}\n`)
    expect(unnamed.code).toBe(1)
  } finally { await fixture.close() }
})

test('a build stamped main whose commit main never landed is refused like a branch build', async () => {
  const { fixture, run } = await stamped({ commit: side, branch: 'main', dirty: false, tag: null })
  try {
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1', POSITRONIC_DEV_SOURCE: source })
    expect(result.stdout).toContain(`red build age: Error: development build of main at ${side.slice(0, 12)} is not on origin/main in ${source}: the night would run code no pull request has landed; fix: ${rebuild(source, fixture.folder)}\n`)
    expect(result.code).toBe(1)
  } finally { await fixture.close() }
})

test('a commit the checkout has never seen, or a checkout with no origin/main, is refused with the fetch that fixes it', async () => {
  const unknown = 'f'.repeat(40)
  const { fixture, run } = await stamped({ commit: unknown, branch: 'main', dirty: false, tag: null })
  const bare = join(scratch, 'no origin')
  try {
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1', POSITRONIC_DEV_SOURCE: source })
    expect(result.stdout).toContain(`red build age: Error: development build of main at ${unknown.slice(0, 12)} names a commit ${source} has never seen; fix: git -C ${word(source)} fetch origin, then run '${(await readConfig(fixture.folder)).runtime}' doctor --folder '${fixture.folder}' again\n`)
    git(scratch, 'init', '-q', '-b', 'main', bare)
    const noOrigin = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1', POSITRONIC_DEV_SOURCE: bare })
    expect(noOrigin.stdout).toContain(`red build age: Error: ${bare} has no origin/main to compare the build with; fix: git -C ${word(bare)} fetch origin, then run '${(await readConfig(fixture.folder)).runtime}' doctor --folder '${fixture.folder}' again\n`)
    expect(noOrigin.code).toBe(1)
  } finally { await fixture.close() }
})

test('a development build of current main is green', async () => {
  const { fixture, run, gitCalls } = await stamped({ commit: head, branch: 'main', dirty: false, tag: null })
  try {
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1', POSITRONIC_DEV_SOURCE: source })
    expect(result.stdout).toContain('green stamp\ngreen build age\n')
    expect(result.code).toBe(0)
    // Doctor reads what the checkout last fetched; it never fetches, so a locked credential store cannot stall it.
    expect(gitCalls.map(args => args[2])).toEqual(['rev-parse', 'cat-file', 'merge-base', 'rev-list'])
  } finally { await fixture.close() }
})

test('with no checkout named, a development build of main is refused because its age is unknown', async () => {
  const { fixture, run, gitCalls } = await stamped({ commit: older, branch: 'main', dirty: false, tag: null })
  try {
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1' })
    expect(result.stdout).toContain(`red build age: Error: development build of main at ${older.slice(0, 12)}: doctor cannot tell whether main has moved since without the checkout it was built from; fix: export POSITRONIC_DEV_SOURCE=<checkout> to name it, then run '${(await readConfig(fixture.folder)).runtime}' doctor --folder '${fixture.folder}' again\n`)
    expect(result.code).toBe(1)
    expect(gitCalls).toEqual([])
  } finally { await fixture.close() }
})

test('a tagged release and a scratch install keep their default path and never ask git', async () => {
  const released = await stamped({ commit: older, branch: 'main', dirty: false, tag: 'v0.1.0' })
  const scratchBuild = await stamped({ commit: side, branch: 'feat/side', dirty: false, tag: null })
  try {
    const tagged = await doctor(released.fixture.folder, released.fixture.home, released.run, released.fixture.pkg, { POSITRONIC_DEV_SOURCE: source })
    expect(tagged.stdout).toContain('green stamp\n')
    expect(tagged.stdout).not.toContain('build age')
    expect(released.gitCalls).toEqual([])
    // A scratch install builds from whatever branch is checked out and runs no night.
    for (const env of [{ POSITRONIC_TEST_INSTANCE: '1' }, { DEVELOPMENT_SKELETON: '/skeleton' }]) {
      const result = await doctor(scratchBuild.fixture.folder, scratchBuild.fixture.home, scratchBuild.run, scratchBuild.fixture.pkg, { ...env, POSITRONIC_DEV_SOURCE: source })
      expect(result.stdout).toContain('green stamp\n')
      expect(result.stdout).not.toContain('build age')
    }
    expect(scratchBuild.gitCalls).toEqual([])
  } finally { await released.fixture.close(); await scratchBuild.fixture.close() }
})
