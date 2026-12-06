#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const invokedAs = basename(process.argv[1] ?? '')
const helperMode = process.argv[2]

let interrupted = false
const onSignal = () => { interrupted = true }
process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)

try {
  if (helperMode === '--systemctl-proxy') await systemctlProxy(process.argv.slice(3))
  else if (helperMode === '--herdr-stub') await herdrStub(process.argv.slice(3))
  else if (helperMode === '--loginctl-stub' || invokedAs === 'loginctl') process.exit(0)
  else if (invokedAs === 'systemctl') await systemctlProxy(process.argv.slice(2))
  else if (invokedAs === 'herdr') await herdrStub(process.argv.slice(2))
  else {
    const node = await supportedNode()
    console.log(`Node: ${node.path} (${node.version})`)
    await liveProof(node)
    console.log('PASS: systemd fired the Positronic lane, which booted and ended a daemon run, and the service completed successfully.')
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`FAIL: ${message}`)
  process.exitCode = 1
}

async function liveProof(node) {
  const proof = await prepareProof(node)
  try {
    await buildScratchRelease(proof)
    await armTimer(proof)
    await waitForFire(proof)
  } finally {
    await cleanUp(proof)
  }
}

async function prepareProof(node) {
  const root = resolve(dirname(script), '..')
  const userUnits = await systemdUserUnitDirectory()
  const systemctl = execFileSync('which', ['systemctl'], { encoding: 'utf8' }).trim()
  const repoTemp = join(root, 'node_modules', '.tmp')
  const scratchParent = await exists(repoTemp) ? repoTemp : tmpdir()
  await mkdir(scratchParent, { recursive: true })
  const scratch = await mkdtemp(join(scratchParent, 'positronic-live-systemd-lane-'))
  const home = join(scratch, 'home')
  const bin = join(scratch, 'bin')
  const instance = join(scratch, 'instance')
  const release = join(scratch, 'release')
  const log = join(scratch, 'wake.log')
  const basePath = `${bin}:${dirname(node.path)}:${process.env.PATH ?? '/usr/bin:/bin'}`
  const name = `lp${process.pid}${Date.now().toString(36)}`.slice(0, 24)
  const prefix = `dev.positronic.${name}.`
  const laneName = 'daily'
  const now = new Date()
  const target = new Date(Math.ceil(now.getTime() / 60_000) * 60_000 + 60_000)
  const until = new Date(target.getTime() + 3 * 60 * 60_000)
  const at = `${two(target.getHours())}:${two(target.getMinutes())}`
  const untilTime = `${two(until.getHours())}:${two(until.getMinutes())}`
  const timer = `${prefix}${laneName}.timer`
  const service = `${prefix}${laneName}.service`
  const userDir = join(home, '.config', 'systemd', 'user')
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PATH: basePath,
    POSITRONIC_PROOF_LOG: log,
    POSITRONIC_PROOF_PREFIX: prefix,
    POSITRONIC_PROOF_UNIT_DIR: userDir,
    POSITRONIC_PROOF_LINK_DIR: userUnits,
    POSITRONIC_REAL_SYSTEMCTL: systemctl,
  }
  await mkdir(bin, { recursive: true })
  await mkdir(instance, { recursive: true })
  await writeExecutable(join(bin, 'systemctl'), `#!/bin/sh\nexec ${shellQuote(node.path)} ${shellQuote(script)} --systemctl-proxy "$@"\n`)
  await writeExecutable(join(bin, 'herdr'), `#!/bin/sh\nexec ${shellQuote(node.path)} ${shellQuote(script)} --herdr-stub "$@"\n`)
  await writeExecutable(join(bin, 'loginctl'), `#!/bin/sh\nexec ${shellQuote(node.path)} ${shellQuote(script)} --loginctl-stub "$@"\n`)
  return { root, userUnits, systemctl, scratch, home, bin, instance, release, log, node, basePath, name, prefix, laneName, target, at, untilTime, timer, service, userDir, env }
}

async function buildScratchRelease(proof) {
  execFileSync(proof.node.path, [join(proof.root, 'scripts', 'build-release.mjs'), proof.release], {
    cwd: proof.root, env: proof.env, stdio: 'inherit', timeout: 120_000,
  })
  const runtime = join(proof.release, 'package', 'bin', 'positronic.mjs')
  const roots = Object.fromEntries(['claude', 'cursor', 'copilot', 'codex', 'pi', 'opencode']
    .map(harness => [harness, join(proof.home, '.config', 'positronic', proof.name, harness)]))
  const config = {
    name: proof.name,
    folder: proof.instance,
    session: proof.name,
    chat: { harness: 'codex' },
    tasks: { harnesses: ['codex'] },
    lanes: [{ name: proof.laneName, at: proof.at, until: proof.untilTime, on: true }],
    recall: false,
    seeds: { rate: 1, ceiling: 1 },
    roots,
    runtime,
    scope: { repos: [proof.instance], recall: join(proof.instance, 'recall'), vault: join(proof.instance, 'vault') },
  }
  await writeFile(join(proof.instance, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  proof.runtime = runtime
}

async function armTimer(proof) {
  console.log(`Target local time: ${proof.target.toString()}`)
  console.log(`Scratch instance: ${proof.instance}`)
  const armed = execFileSync(proof.node.path, [proof.runtime, 'schedule', '--folder', proof.instance], {
    cwd: proof.root, env: proof.env, encoding: 'utf8', timeout: 30_000,
  })
  process.stdout.write(armed)
  if (!armed.includes('Lane jobs loaded.')) throw new Error('positronic schedule did not load the test timer')
  const timerFile = join(proof.userDir, proof.timer)
  const timerText = await readFile(timerFile, 'utf8')
  if (!timerText.includes(`OnCalendar=*-*-* ${proof.at}:00\nAccuracySec=1s`)) {
    throw new Error('the generated timer did not retain the configured minute and one-second accuracy')
  }
  const listed = execFileSync(proof.systemctl, ['--user', 'list-timers', '--all', '--no-pager', proof.timer], {
    encoding: 'utf8', timeout: 10_000,
  })
  process.stdout.write(listed)
}

async function waitForFire(proof) {
  const deadline = Date.now() + Math.max(150_000, proof.target.getTime() - Date.now() + 30_000)
  while (Date.now() < deadline) {
    const state = showService(proof)
    const properties = parseProperties(state)
    const started = Boolean(properties.ExecMainStartTimestamp && properties.ExecMainStartTimestamp !== 'n/a')
    if (started && ['inactive', 'failed'].includes(properties.ActiveState ?? '')) {
      if (properties.Result !== 'success' || properties.ExecMainStatus !== '0') {
        throw await serviceFailure(proof, `the systemd service failed (Result=${properties.Result ?? 'unknown'}, ExecMainStatus=${properties.ExecMainStatus ?? 'unknown'})`)
      }
      // The fire runs `positronic schedule run`, which boots the daemon for the window's run.
      const fired = await daemonRun(proof)
      if (!fired) throw await serviceFailure(proof, 'the systemd service completed without booting a daemon run for the lane window')
      process.stdout.write(state)
      console.log(`FIRED: daemon run ${fired.run}: ${fired.kinds.join(', ')}`)
      return
    }
    if (interrupted) throw new Error('interrupted while waiting for the live timer')
    await sleep(1000)
  }
  const timerState = capture(proof.systemctl, ['--user', 'show', '--no-pager', proof.timer, '-p', 'ActiveState', '-p', 'NextElapseUSecRealtime'])
  process.stdout.write(timerState.output)
  throw await serviceFailure(proof, 'the systemd timer did not fire the lane before the deadline')
}

function showService(proof) {
  return execFileSync(proof.systemctl, [
    '--user', 'show', '--no-pager', proof.service,
    '-p', 'Result', '-p', 'ExecMainStatus', '-p', 'ExecMainStartTimestamp', '-p', 'ActiveState',
  ], { encoding: 'utf8', timeout: 10_000 })
}

function parseProperties(output) {
  return Object.fromEntries(output.trim().split('\n').map(line => {
    const separator = line.indexOf('=')
    return separator < 0 ? ['', ''] : [line.slice(0, separator), line.slice(separator + 1)]
  }))
}

async function serviceFailure(proof, message) {
  const state = capture(proof.systemctl, [
    '--user', 'show', '--no-pager', proof.service,
    '-p', 'Result', '-p', 'ExecMainStatus', '-p', 'ExecMainStartTimestamp', '-p', 'ActiveState',
  ])
  if (state.output) process.stdout.write(state.output)
  const journal = capture('journalctl', ['--user', '-u', proof.service, '--no-pager', '--output=short-precise'])
  process.stdout.write(`Journal for ${proof.service}:\n${journal.output || journal.error || '(no journal output)'}\n`)
  return new Error(message)
}

function capture(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 10_000 })
  return {
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    error: result.error ? String(result.error) : '',
  }
}

async function cleanUp(proof) {
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
  try { execFileSync(proof.systemctl, ['--user', 'disable', '--now', proof.timer], { stdio: 'ignore', timeout: 10_000 }) } catch { /* already inactive */ }
  for (const file of [proof.timer, proof.service]) {
    const path = join(proof.userUnits, file)
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink() && await realpath(path) === join(proof.userDir, file)) await unlink(path)
    } catch { /* not linked */ }
  }
  const enabledPath = join(proof.userUnits, 'timers.target.wants', proof.timer)
  try {
    const info = await lstat(enabledPath)
    if (info.isSymbolicLink() && await realpath(enabledPath) === join(proof.userDir, proof.timer)) await unlink(enabledPath)
  } catch { /* not enabled */ }
  try { execFileSync(proof.systemctl, ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 10_000 }) } catch { /* manager may be unavailable */ }
  await rm(proof.scratch, { recursive: true, force: true })
}

async function supportedNode() {
  if (process.platform !== 'linux') throw new Error('the live systemd proof runs on Linux only')
  const candidates = new Set([
    process.execPath,
    ...(process.env.PATH ?? '').split(':').filter(Boolean).map(directory => join(directory, 'node')),
  ])
  for (const candidate of candidates) {
    const version = nodeVersion(candidate)
    if (version) return { path: candidate, version }
  }
  const path = await installNode24()
  const version = nodeVersion(path)
  if (!version) throw new Error(`Node 24 installation did not produce a runnable binary at ${path}`)
  return { path, version }
}

function nodeVersion(path) {
  try {
    const version = execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim()
    const major = Number(version.match(/^v(\d+)\./)?.[1])
    return major >= 24 && major < 27 ? version : null
  } catch { return null }
}

async function installNode24() {
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : ''
  if (!arch) throw new Error(`automatic Node 24 setup does not support ${process.arch}`)
  const version = '24.22.2'
  const stem = `node-v${version}-linux-${arch}`
  const archive = `${stem}.tar.xz`
  const root = join(homedir(), '.local', 'share', 'positronic', 'toolchains')
  const installRoot = join(root, stem)
  const node = join(installRoot, 'bin', 'node')
  if (await exists(installRoot)) {
    if (nodeVersion(node)) return node
    throw new Error(`Node toolchain directory already exists but is unusable: ${installRoot}`)
  }
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, '.node24-install-'))
  try {
    const baseUrl = `https://nodejs.org/dist/v${version}`
    const archiveBytes = await download(`${baseUrl}/${archive}`)
    const checksums = (await download(`${baseUrl}/SHASUMS256.txt`)).toString('utf8')
    const checksumLine = checksums.split('\n').find(line => line.trim().endsWith(archive))
    const expected = checksumLine?.trim().split(/\s+/)[0]
    const actual = createHash('sha256').update(archiveBytes).digest('hex')
    if (!expected || expected !== actual) throw new Error('Node 24 archive checksum verification failed')
    const archivePath = join(staging, archive)
    await writeFile(archivePath, archiveBytes)
    execFileSync('tar', ['-xJf', archivePath, '-C', staging], { stdio: 'ignore', timeout: 60_000 })
    await rename(join(staging, stem), installRoot)
    return node
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`could not install Node ${version} under ~/.local without sudo: ${message}`)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(90_000) })
  if (!response.ok) throw new Error(`download failed (${response.status}): ${url}`)
  return Buffer.from(await response.arrayBuffer())
}

async function systemctlProxy(args) {
  const real = process.env.POSITRONIC_REAL_SYSTEMCTL
  if (!real) throw new Error('missing POSITRONIC_REAL_SYSTEMCTL')
  if (args[0] === '--user' && args[1] === 'daemon-reload') {
    const directory = process.env.POSITRONIC_PROOF_UNIT_DIR
    const linkDirectory = process.env.POSITRONIC_PROOF_LINK_DIR
    const prefix = process.env.POSITRONIC_PROOF_PREFIX
    if (!directory || !linkDirectory || !prefix) throw new Error('missing live-proof unit configuration')
    await mkdir(linkDirectory, { recursive: true })
    for (const file of await readdir(directory)) {
      if (!file.startsWith(prefix)) continue
      const source = join(directory, file)
      if (file.endsWith('.service')) await addScratchEnvironment(source)
      const destination = join(linkDirectory, file)
      if (await exists(destination)) {
        if (await realpath(destination) !== source) throw new Error(`refusing to replace existing systemd unit ${file}`)
      } else {
        await symlink(source, destination)
      }
    }
  }
  try {
    const result = execFileSync(real, args, { encoding: 'utf8', timeout: 30_000 })
    process.stdout.write(result)
  } catch (error) {
    process.stderr.write(error.stderr?.toString() ?? String(error))
    process.exit(error.status ?? 1)
  }
}

async function addScratchEnvironment(file) {
  let unit = await readFile(file, 'utf8')
  if (unit.includes('POSITRONIC_PROOF_LOG=')) return
  const variables = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    POSITRONIC_PROOF_LOG: process.env.POSITRONIC_PROOF_LOG,
  }
  const lines = Object.entries(variables).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value ?? ''}`)}\n`).join('')
  unit = unit.replace('[Service]\n', `[Service]\n${lines}`)
  await writeFile(file, unit)
}

async function daemonRun(proof) {
  const runs = join(proof.env.XDG_STATE_HOME, 'positronic', proof.name, 'runs')
  for (const run of await readdir(runs).catch(() => [])) {
    if (!run.endsWith(`-${proof.laneName}`)) continue
    const text = await readFile(join(runs, run, 'log.jsonl'), 'utf8').catch(() => '')
    const kinds = text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line).kind } catch { return 'unreadable' } })
    if (kinds.includes('run.claimed') && kinds.includes('run.ended')) return { run, kinds: [...new Set(kinds)] }
  }
  return null
}

async function herdrStub(args) {
  if (args.includes('get') && args.includes('agent')) {
    process.stdout.write('{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}\n')
    return
  }
  if (args.includes('prompt') && args.includes('agent')) {
    const log = process.env.POSITRONIC_PROOF_LOG
    if (!log) throw new Error('missing POSITRONIC_PROOF_LOG')
    await writeFile(log, `${new Date().toISOString()} ${args.join(' ')}\n`, { flag: 'a' })
    process.stdout.write('{"result":{}}\n')
    return
  }
  process.stdout.write('{"result":{}}\n')
}

async function systemdUserUnitDirectory() {
  const systemctl = execFileSync('which', ['systemctl'], { encoding: 'utf8' }).trim()
  const environment = execFileSync(systemctl, ['--user', 'show-environment'], { encoding: 'utf8', timeout: 10_000 })
  const values = Object.fromEntries(environment.split('\n').map(line => {
    const split = line.indexOf('=')
    return split < 0 ? ['', ''] : [line.slice(0, split), line.slice(split + 1)]
  }))
  const home = values.HOME || homedir()
  return join(values.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user')
}

function systemdQuote(value) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
}

function shellQuote(value) { return `'${value.replaceAll("'", "'\\''")}'` }
async function writeExecutable(path, text) {
  await writeFile(path, text)
  await chmod(path, 0o755)
}
function two(value) { return String(value).padStart(2, '0') }
function sleep(milliseconds) { return new Promise(resolveSleep => setTimeout(resolveSleep, milliseconds)) }
async function exists(path) { try { await lstat(path); return true } catch { return false } }
