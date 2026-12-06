// @ts-check
import { access, chmod, mkdir, mkdtemp, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { availableParallelism, loadavg, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

const execFileAsync = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const nameList = process.env['POSITRONIC_NAME_LIST_FILE']
const workerCount = Number.parseInt(process.env['POSITRONIC_LOAD_WORKERS'] ?? '34', 10)
const targetLoad = 33
const rounds = Number.parseInt(process.env['POSITRONIC_LOAD_ROUNDS'] ?? '3', 10)
const workerCode = 'require("node:os").setPriority(0, 19); let value = 0; for (;;) value = Math.imul(value + 1, 48271)'

/** @param {string} command @param {string[]} args @param {string} cwd */
async function run(command, args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', env: process.env })
    child.once('error', reject)
    child.once('exit', (code, signal) => resolvePromise(code ?? (signal ? 1 : 0)))
  })
}

/** @param {string[]} args @param {string} cwd */
async function git(args, cwd) {
  await execFileAsync('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 })
}

/** @param {string} label */
async function uptime(label) {
  const { stdout } = await execFileAsync('uptime', [], { encoding: 'utf8' })
  process.stdout.write(`${label}: ${stdout.trim()}\n`)
}

async function waitForLoad() {
  const deadline = performance.now() + 15 * 60_000
  while (loadavg()[0] <= targetLoad) {
    if (performance.now() >= deadline) {
      throw new Error(`one-minute load average did not exceed ${targetLoad} within 15 minutes`)
    }
    await delay(1_000)
  }
  process.stdout.write(`one-minute load average: ${loadavg()[0].toFixed(2)}\n`)
}

if (!nameList) throw new Error('Set POSITRONIC_NAME_LIST_FILE to the external restricted-name list.')
const nameListPath = resolve(nameList)
const nameListRelative = relative(root, nameListPath)
if (nameListRelative === '' || (!nameListRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && nameListRelative !== '..')) {
  throw new Error('POSITRONIC_NAME_LIST_FILE must be outside this repository.')
}
if (!isAbsolute(nameList)) throw new Error('POSITRONIC_NAME_LIST_FILE must be an absolute path.')
try {
  await access(nameListPath, constants.R_OK)
  if ((await readFile(nameListPath, 'utf8')).split(/\r?\n/u).every((line) => line.trim() === '')) {
    throw new Error('the configured restricted-name list is empty')
  }
} catch (error) {
  if (error instanceof Error && error.message === 'the configured restricted-name list is empty') throw error
  throw new Error('POSITRONIC_NAME_LIST_FILE must point to a readable, nonempty file outside this repository.')
}
if (!Number.isInteger(workerCount) || workerCount < 34) {
  throw new Error('POSITRONIC_LOAD_WORKERS must be an integer of at least 34.')
}
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 3) {
  throw new Error('POSITRONIC_LOAD_ROUNDS must be an integer from 1 to 3.')
}
if (workerCount > Math.max(availableParallelism() * 4, 256)) {
  throw new Error('POSITRONIC_LOAD_WORKERS is too high for this machine.')
}

const configuredTempBase = process.env['POSITRONIC_LOAD_TMPDIR'] ?? tmpdir()
const tempBase = resolve(configuredTempBase)
const tempBaseRelative = relative(root, tempBase)
if (tempBaseRelative === '' || (!tempBaseRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && tempBaseRelative !== '..')) {
  throw new Error('POSITRONIC_LOAD_TMPDIR must be outside this repository.')
}
await access(tempBase, constants.R_OK | constants.W_OK)
const filesystem = await statfs(tempBase)
if (filesystem.bavail * filesystem.bsize < 1024 ** 3) {
  throw new Error('POSITRONIC_LOAD_TMPDIR must have at least 1 GiB free; set it to an external path with enough space.')
}
const scratchRoot = await mkdtemp(join(tempBase, 'positronic-load-tmp-'))
process.env['TMPDIR'] = scratchRoot
const scratch = await mkdtemp(join(tmpdir(), 'positronic-load-check-'))
const clone = join(scratch, 'push-clone')
const bare = join(scratch, 'push-target.git')
process.env['POSITRONIC_CHECK_LOCK_DIRECTORY'] = join(scratch, 'full-check.lock')
process.env['HOME'] = join(scratch, 'home')
process.env['XDG_CONFIG_HOME'] = join(process.env['HOME'], 'xdg', 'config')
process.env['XDG_CACHE_HOME'] = join(process.env['HOME'], 'xdg', 'cache')
process.env['XDG_DATA_HOME'] = join(process.env['HOME'], 'xdg', 'data')
const fakeBin = join(scratch, 'bin')
await mkdir(fakeBin, { recursive: true })
await mkdir(process.env['HOME'], { recursive: true })
for (const tool of ['herdr', 'memex', 'claude', 'codex', 'copilot', 'pi', 'opencode', 'agent',
  'launchctl', 'systemctl', 'loginctl', 'crontab', 'at', 'powershell.exe', 'gh']) {
  const stub = join(fakeBin, tool)
  await writeFile(stub, '#!/bin/sh\nexit 127\n')
  await chmod(stub, 0o755)
}
process.env['PATH'] = `${fakeBin}${process.env['PATH'] ? `:${process.env['PATH']}` : ''}`
/** @type {import('node:child_process').ChildProcess[]} */
const workers = []
let failed = false

try {
  await uptime('uptime before')
  for (let index = 0; index < workerCount; index += 1) {
    workers.push(spawn(process.execPath, ['-e', workerCode], { stdio: 'ignore' }))
  }

  await git(['clone', '--shared', '--no-checkout', root, clone], scratch)
  await git(['checkout', '-B', 'load-hook-probe', 'HEAD'], clone)
  const { stdout: mainRef } = await execFileAsync('git', ['rev-parse', 'origin/main'], { cwd: root })
  await git(['update-ref', 'refs/remotes/origin/main', mainRef.trim()], clone)
  const installCode = await run('pnpm', ['install', '--ignore-scripts'], clone)
  if (installCode !== 0) throw new Error(`second clone dependency install failed with exit ${installCode}`)
  await git(['config', 'user.name', 'Positronic load probe'], clone)
  await git(['config', 'user.email', 'load-probe@localhost'], clone)
  await git(['init', '--bare', bare], scratch)

  for (let index = 1; index <= rounds; index += 1) {
    if (index === rounds) {
      process.stdout.write('merging current origin/main before the final check\n')
      await git([
        '-c', 'user.name=Positronic load probe',
        '-c', 'user.email=load-probe@localhost',
        'merge', '--no-edit', 'origin/main',
      ], root)
    }
    await waitForLoad()
    process.stdout.write(`check ${index}/${rounds} starting\n`)
    const checkStarted = performance.now()
    const check = run('pnpm', ['check'], root).then((code) => ({
      code,
      elapsed: ((performance.now() - checkStarted) / 1_000).toFixed(2),
    }))

    /** @type {Promise<number> | null} */
    let push = null
    if (index === 1) {
      await delay(100)
      const config = join(clone, 'vitest.config.ts')
      const prior = await readFile(config, 'utf8')
      await writeFile(config, `${prior}\n// synthetic pre-push load probe round ${index}\n`)
      await git(['add', 'vitest.config.ts'], clone)
      await git(['commit', '-m', 'test: trigger concurrent pre-push check'], clone)
      push = run('git', [
        '-c', `core.hooksPath=${join(root, '.githooks')}`,
        'push', bare, 'HEAD:refs/heads/load-probe',
      ], clone)
    }

    const [{ code: checkCode, elapsed }, pushCode] = await Promise.all([
      check,
      push ?? Promise.resolve(null),
    ])
    process.stdout.write(`check ${index}: wall=${elapsed}s exit=${checkCode}`)
    if (pushCode !== null) process.stdout.write(`; concurrent push exit=${pushCode}`)
    process.stdout.write('\n')
    if (checkCode !== 0 || (pushCode !== null && pushCode !== 0)) failed = true
  }
} finally {
  for (const worker of workers) {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
  }
  await Promise.all(workers.map((worker) => new Promise((resolvePromise) => {
    if (worker.exitCode !== null || worker.signalCode !== null) resolvePromise(undefined)
    else worker.once('exit', resolvePromise)
  })))
  await uptime('uptime after')
  await rm(scratch, { recursive: true, force: true })
  await rm(scratchRoot, { recursive: true, force: true })
}

if (failed) process.exitCode = 1
