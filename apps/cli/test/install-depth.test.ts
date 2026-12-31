import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { Command } from '../src/command.js'
import { init } from '../src/install.js'
import { harness, questions, readConfig } from '../src/install-config.js'
import { installRelease } from '../src/install-release.js'
import { installedRuntime } from '../src/installed-runtime.js'
import { installFixture } from './install-fixture.js'

const temporary = (prefix: string) => mkdtemp(join(tmpdir(), prefix))

async function answerConfig(home: string, folder: string, name = 'nova') {
  const answers = [name, folder, 'codex', '', '']
  return questions(async () => answers.shift()!, home)
}

test('init returns the caller-readable refusal shape for invalid arguments and rejected prompts', async () => {
  const root = await temporary('positronic-init-refusal-depth-')
  const home = join(root, 'home')
  const packaged = join(root, 'package')
  let asks = 0
  const invalid = await init(['--unknown'], async () => { asks++; return '' }, home, () => '', packaged, '24.0.0', {})
  expect(invalid).toEqual({ code: 1, stdout: '', stderr: "Unknown option '--unknown'\n" })
  expect(asks).toBe(0)

  const refused = await init([], async () => { throw new Error('prompt closed') }, home, () => '', packaged, '24.0.0', {})
  expect(refused).toEqual({ code: 1, stdout: '', stderr: 'prompt closed\n' })
  await expect(access(home)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(packaged)).rejects.toMatchObject({ code: 'ENOENT' })
  await rm(root, { recursive: true, force: true })
})

test('install config accepts a maximum length name and rejects malformed harnesses and lane boundaries', async () => {
  const root = await temporary('positronic-config-depth-')
  try {
    const maxName = 'a'.padEnd(23, 'b')
    expect((await answerConfig(join(root, 'home'), join(root, 'instance'), maxName)).name).toBe(maxName)
    expect(() => harness('unknown')).toThrow('Unknown harness unknown; choose claude, cursor, copilot, codex, pi, opencode, agy')
    await expect(answerConfig(join(root, 'home'), join(root, 'bad-name'), 'a'.padEnd(24, 'b'))).rejects.toThrow('Name must be a lowercase plain name, at most 23 characters')
    for (const lane of ['night@24:00-07:00', 'night@23:60-07:00', 'night@23:00-29:00', 'night@23:00-07:60', 'broken']) {
      await expect(questions(async prompt => ({
        'Name: ': 'nova', 'Folder: ': join(root, 'other'), 'Chat harness (claude, cursor, copilot, codex, pi, opencode, agy): ': 'codex',
        'Task harnesses (default chat harness): ': '', 'Lanes (none, or name@HH:MM-HH:MM; default none): ': lane,
      })[prompt]!, join(root, 'home'))).rejects.toThrow('Lane format is name@HH:MM-HH:MM')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('readConfig reports missing, malformed and mismatched instance files with actionable errors', async () => {
  const root = await temporary('positronic-config-read-depth-')
  try {
    const folder = join(root, 'instance')
    await mkdir(folder)
    await expect(readConfig(folder)).rejects.toThrow("Missing positronic.config.json; fix: run '<path to the intended release binary>' init")
    await writeFile(join(folder, 'positronic.config.json'), '{')
    await expect(readConfig(folder)).rejects.toThrow(SyntaxError)
    const config = await answerConfig(join(root, 'home'), folder)
    config.folder = join(root, 'different')
    await mkdir(config.folder)
    await writeFile(join(folder, 'positronic.config.json'), JSON.stringify(config))
    await expect(readConfig(folder)).rejects.toThrow('Config folder mismatch; fix: load the declared instance folder')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('installRelease checks source and destination before replacing existing instance files', async () => {
  const root = await temporary('positronic-release-depth-')
  try {
    const packaged = join(root, 'package')
    const source = join(packaged, 'skeleton')
    const destination = join(root, 'destination')
    await mkdir(source, { recursive: true })
    await writeFile(join(packaged, 'package.json'), '{"version":"2.3.4"}')
    await writeFile(join(source, 'preserved.txt'), 'replacement')
    await mkdir(destination)
    await writeFile(join(destination, 'preserved.txt'), 'keep me')
    await expect(installRelease(destination, undefined, packaged)).rejects.toMatchObject({ code: 'ERR_FS_CP_EEXIST' })
    expect(await readFile(join(destination, 'preserved.txt'), 'utf8')).toBe('keep me')
    const missingSource = join(root, 'missing-source')
    await expect(installRelease(missingSource, missingSource, packaged)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(missingSource)).rejects.toThrow()

    const emptySource = join(root, 'empty-source')
    const emptyDestination = join(root, 'empty-destination')
    await mkdir(emptySource)
    expect(await installRelease(emptyDestination, emptySource, packaged)).toContain('Warning: --from')
    expect(await readFile(join(emptyDestination, '.positronic-version'), 'utf8')).toBe('2.3.4\n')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('installRelease refuses a missing or malformed release version before creating destination files', async () => {
  const root = await temporary('positronic-release-version-depth-')
  try {
    const packaged = join(root, 'package')
    await mkdir(join(packaged, 'skeleton'), { recursive: true })
    const destination = join(root, 'destination')
    await expect(installRelease(destination, undefined, packaged)).rejects.toThrow('Release manifest missing; install a release tarball')
    await expect(access(destination)).rejects.toThrow()
    await writeFile(join(packaged, 'package.json'), '{"version":7}')
    await expect(installRelease(destination, undefined, packaged)).rejects.toThrow('Release version missing')
    await expect(access(destination)).rejects.toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function runtimePackage(root: string, version: string) {
  const packaged = join(root, 'package')
  await mkdir(join(packaged, 'bin'), { recursive: true })
  await mkdir(join(packaged, 'engine'))
  await mkdir(join(packaged, 'skeleton'))
  await mkdir(join(packaged, 'skills'))
  await writeFile(join(packaged, 'bin/positronic.mjs'), '#!/usr/bin/env node\n' + version + '\n')
  await writeFile(join(packaged, 'engine/main'), 'engine-' + version)
  await writeFile(join(packaged, 'skeleton/README.md'), 'skeleton-' + version)
  await writeFile(join(packaged, 'skills/SKILL.md'), 'skills-' + version)
  await writeFile(join(packaged, 'package.json'), JSON.stringify({ version }))
  return packaged
}

test('installedRuntime validates release version grammar before creating its home destination', async () => {
  const root = await temporary('positronic-runtime-version-depth-')
  try {
    const home = join(root, 'home')
    const missingPackage = join(root, 'missing-manifest')
    await mkdir(missingPackage)
    await expect(installedRuntime(missingPackage, home, 'missing')).rejects.toThrow('Release manifest missing')
    const packaged = await runtimePackage(root, '1.2.3-beta.1')
    const runtime = await installedRuntime(packaged, home, 'nova')
    expect(runtime).toBe(join(home, '.local/share/positronic/nova/releases/1.2.3-beta.1/bin/positronic.mjs'))
    await expect(access(runtime)).resolves.toBeUndefined()
    const invalidRoot = join(root, 'invalid')
    const invalidPackage = await runtimePackage(invalidRoot, 'v1.2.3')
    await expect(installedRuntime(invalidPackage, home, 'bad')).rejects.toThrow('Invalid release version')
    await expect(access(join(home, '.local/share/positronic/bad'))).rejects.toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('installedRuntime installs executable artifacts, a relative launcher and refreshes an existing release', async () => {
  const root = await temporary('positronic-runtime-copy-depth-')
  try {
    const packaged = await runtimePackage(root, '1.2.3')
    const home = join(root, 'home')
    const runtime = await installedRuntime(packaged, home, 'nova')
    const destination = join(home, '.local/share/positronic/nova/releases/1.2.3')
    expect(await readFile(join(destination, 'engine/main'), 'utf8')).toBe('engine-1.2.3')
    expect(await readFile(join(destination, 'skeleton/README.md'), 'utf8')).toBe('skeleton-1.2.3')
    expect(await readFile(join(destination, 'skills/SKILL.md'), 'utf8')).toBe('skills-1.2.3')
    expect(await readFile(join(destination, 'package.json'), 'utf8')).toContain('1.2.3')
    expect((await lstat(runtime)).mode & 0o111).toBeTruthy()
    expect(await readlink(join(destination, 'bin/positronic'))).toBe('positronic.mjs')

    await writeFile(join(packaged, 'engine/main'), 'engine-refreshed')
    await rm(join(destination, 'bin/positronic'))
    await symlink('stale-target', join(destination, 'bin/positronic'))
    await installedRuntime(packaged, home, 'nova')
    expect(await readFile(join(destination, 'engine/main'), 'utf8')).toBe('engine-refreshed')
    expect(await readlink(join(destination, 'bin/positronic'))).toBe('positronic.mjs')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('installedRuntime returns its path when the package already is its versioned destination', async () => {
  const root = await temporary('positronic-runtime-same-depth-')
  try {
    const home = join(root, 'home')
    const packaged = join(home, '.local/share/positronic/nova/releases/1.2.3')
    await mkdir(packaged, { recursive: true })
    await writeFile(join(packaged, 'package.json'), '{"version":"1.2.3"}')
    expect(await installedRuntime(packaged, home, 'nova')).toBe(join(packaged, 'bin/positronic.mjs'))
    await expect(access(join(packaged, 'bin/positronic.mjs'))).rejects.toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})

const loadsJob = (program: string, args: string[]) =>
  program === 'systemctl' && args.includes('enable') || program === 'launchctl' && args[0] === 'bootstrap'

const scratchGit = (home: string) => ({ PATH: process.env['PATH'], HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' })

/**
 * Doctor judges each lane job as the scheduler runs it: its Node must answer `--version` in range,
 * and herdr must be on the PATH the job was written with. A stub herdr goes first on PATH for the test.
 */
afterEach(() => { vi.unstubAllEnvs() })

async function laneJobsCanLoad(root: string): Promise<void> {
  const tools = join(root, 'lane-tools')
  await mkdir(tools, { recursive: true })
  await writeFile(join(tools, 'herdr'), '#!/bin/sh\necho herdr test\n')
  await chmod(join(tools, 'herdr'), 0o755)
  vi.stubEnv('PATH', `${tools}:${process.env['PATH'] ?? ''}`)
}

/** The fixture's stubbed tools, except that `git init` and `git remote` really run, in a scratch HOME with no system git config. */
function realGitInit(fixture: Awaited<ReturnType<typeof installFixture>>): Command {
  const env = scratchGit(fixture.home)
  return (program, args, cwd, commandEnv) => {
    if (args.length === 1 && args[0] === '--version' && /(^|\/)node$/.test(program)) return process.version
    if (program === 'git' && (args[0] === 'init' || args[0] === 'remote')) {
      fixture.calls.push([program, ...args])
      return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    }
    return fixture.run(program, args, cwd, commandEnv)
  }
}

test('the instance folder is a git repository before its first lane job loads', async () => {
  const fixture = await installFixture()
  try {
    await laneJobsCanLoad(fixture.root)
    const repositoryAtLoad: boolean[] = []
    const real = realGitInit(fixture)
    const run: Command = (program, args, cwd, commandEnv) => {
      if (loadsJob(program, args)) repositoryAtLoad.push(existsSync(join(fixture.folder, '.git')))
      return real(program, args, cwd, commandEnv)
    }
    const answers = ['nova', fixture.folder, 'codex', '', 'night@23:00-07:00']
    const result = await init([], async () => answers.shift()!, fixture.home, run, fixture.pkg, '24.0.0', {})
    expect(result.stdout).toContain('Lane jobs loaded.')
    expect(repositoryAtLoad.length).toBeGreaterThan(0)
    expect(repositoryAtLoad[0]).toBe(true)
  } finally { await fixture.close() }
})

test('init --remote adds origin before the first lane job loads, and says so when there is no remote', async () => {
  const url = 'https://example.test/nova.git'
  const lanes = (folder: string) => ['nova', folder, 'codex', '', 'night@23:00-07:00']
  const withRemote = await installFixture()
  try {
    await laneJobsCanLoad(withRemote.root)
    const originAtLoad: string[] = []
    const real = realGitInit(withRemote)
    const run: Command = (program, args, cwd, commandEnv) => {
      if (loadsJob(program, args)) {
        originAtLoad.push(execFileSync('git', ['-C', withRemote.folder, 'remote', 'get-url', 'origin'], { env: scratchGit(withRemote.home), encoding: 'utf8' }).trim())
        withRemote.calls.push([program, ...args])
        return 'present'
      }
      return real(program, args, cwd, commandEnv)
    }
    const answers = lanes(withRemote.folder)
    const result = await init(['--remote', url], async () => answers.shift()!, withRemote.home, run, withRemote.pkg, '24.0.0', {})
    expect(result.stdout).toContain('Lane jobs loaded.')
    expect(result.stdout).not.toContain('No remote')
    const added = withRemote.calls.findIndex(call => call.join('\0') === ['git', 'remote', 'add', 'origin', url].join('\0'))
    const loaded = withRemote.calls.findIndex(call => loadsJob(call[0]!, call.slice(1)))
    expect(added).toBeGreaterThan(-1)
    expect(loaded).toBeGreaterThan(added)
    expect(originAtLoad[0]).toBe(url)
  } finally { await withRemote.close() }

  const without = await installFixture()
  try {
    await laneJobsCanLoad(without.root)
    const run: Command = (program, args, cwd, commandEnv) =>
      args.length === 1 && args[0] === '--version' && /(^|\/)node$/.test(program) ? process.version : without.run(program, args, cwd, commandEnv)
    const answers = lanes(without.folder)
    const result = await init([], async () => answers.shift()!, without.home, run, without.pkg, '24.0.0', {})
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`No remote: commits stay on this disk; fix: git -C '${without.folder}' remote add origin <url>`)
    expect(without.calls.some(call => call[0] === 'git' && call[1] === 'remote')).toBe(false)
  } finally { await without.close() }
})

test('init --force on an instance with a remote runs no fresh git init, keeps origin, and refuses --remote before it writes', async () => {
  const url = 'https://example.test/nova.git'
  const fixture = await installFixture()
  try {
    await laneJobsCanLoad(fixture.root)
    const real = realGitInit(fixture)
    const run: Command = (program, args, cwd, commandEnv) => {
      if (loadsJob(program, args)) { fixture.calls.push([program, ...args]); return 'present' }
      return real(program, args, cwd, commandEnv)
    }
    const answers = () => { const queue = ['nova', fixture.folder, 'codex', '', 'night@23:00-07:00']; return async () => queue.shift()! }
    const origin = () => execFileSync('git', ['-C', fixture.folder, 'remote', 'get-url', 'origin'], { env: scratchGit(fixture.home), encoding: 'utf8' }).trim()
    const gitInits = () => fixture.calls.filter(call => call[0] === 'git' && call[1] === 'init').length
    const remoteCalls = () => fixture.calls.filter(call => call[0] === 'git' && call[1] === 'remote').length

    expect((await init(['--remote', url], answers(), fixture.home, run, fixture.pkg, '24.0.0', {})).code).toBe(0)
    expect(gitInits()).toBe(1)
    expect(origin()).toBe(url)
    const remotesAfterInstall = remoteCalls()

    const rerun = await init(['--force'], answers(), fixture.home, run, fixture.pkg, '24.0.0', {})
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toContain('No remote')
    expect(gitInits()).toBe(1)
    expect(remoteCalls()).toBe(remotesAfterInstall)
    expect(origin()).toBe(url)

    const config = await readFile(join(fixture.folder, 'positronic.config.json'), 'utf8')
    const callsBefore = fixture.calls.length
    const other = 'https://example.test/other.git'
    const refused = await init(['--force', '--remote', other], answers(), fixture.home, run, fixture.pkg, '24.0.0', {})
    expect(refused).toEqual({ code: 1, stdout: '', stderr: `--remote applies to a new install; fix: git -C '${fixture.folder}' remote add origin '${other}'\n` })
    expect(fixture.calls.length).toBe(callsBefore)
    expect(await readFile(join(fixture.folder, 'positronic.config.json'), 'utf8')).toBe(config)
    expect(origin()).toBe(url)
  } finally { await fixture.close() }
})
