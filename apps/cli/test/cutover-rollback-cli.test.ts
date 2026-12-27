/**
 * failure at each cutover boundary, through the real `positronic init --adopt`.
 *
 * `cutover-fence.test.ts` throws from the library's `boundary` hook. Here nothing is
 * hooked: each case makes the step after a boundary fail for a real reason (a folder
 * it cannot write, a busy instance list, a SIGKILL), runs `apps/cli/src/bin.ts` in a
 * scratch HOME on a copied instance, and compares the owner state before and after.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { defaultLocksRoot, machineLocks } from '@positronic/locks'

import { hashes } from '../src/adoption-safety.js'
import { fencePath } from '../src/cutover-marker.js'
import { readInstanceList } from '../src/instance-list.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt', import.meta.url))
const repo = fileURLToPath(new URL('../../../', import.meta.url))
const bin = join(repo, 'apps/cli/src/bin.ts')
const box = { root: '', home: '', folder: '', dispatcher: '', stateHome: '', env: {} as Record<string, string> }

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-cutover-cli-'))
  box.home = join(box.root, 'home')
  box.folder = join(box.root, 'instance')
  box.dispatcher = join(box.root, 'dispatcher')
  box.stateHome = join(box.home, 'state')
  box.env = {
    PATH: process.env['PATH'] ?? '',
    HOME: box.home,
    XDG_STATE_HOME: box.stateHome,
    XDG_CONFIG_HOME: join(box.home, 'config'),
    XDG_DATA_HOME: join(box.home, 'data'),
    XDG_CACHE_HOME: join(box.home, 'cache'),
    TZ: 'UTC',
  }
  await cp(fixture, box.folder, { recursive: true })
  // `wake` reads a config from a folder; this one names the same instance, so it meets the same fence.
  await mkdir(box.dispatcher, { recursive: true })
  await writeFile(join(box.dispatcher, 'positronic.config.json'), (await readFile(join(fixture, 'positronic.config.json'), 'utf8')).replaceAll('/neutral/sample', box.dispatcher))
})

afterEach(async () => {
  for (const path of [box.folder, join(box.stateHome, 'positronic'), join(box.stateHome, 'positronic/machine/cutover')]) await chmod(path, 0o755).catch(() => undefined)
  await rm(box.root, { recursive: true, force: true })
})

type Run = { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string }

function start(args: readonly string[]): { child: ChildProcess; done: Promise<Run> } {
  const child = spawn(process.execPath, ['--import', 'tsx', bin, ...args], { cwd: repo, env: box.env })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const done = new Promise<Run>((resolve) => { child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })) })
  return { child, done }
}

const positronic = (...args: string[]): Promise<Run> => start(args).done
const adoptCli = (): Promise<Run> => positronic('init', '--adopt', box.folder, '--backup', fixture)
const state = (): string => join(box.stateHome, 'positronic', 'sample')
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)

/** Hold the machine instance-list lock as another live instance, as a second registration would. */
async function holdInstanceList(): Promise<() => Promise<void>> {
  const held = await machineLocks({ instance: 'other', root: defaultLocksRoot(box.env, box.home) }).acquire({ kind: 'resource', resource: 'instance-list' })
  if (held.kind !== 'held') throw new Error('test setup: instance-list lock busy')
  return async () => { await held.lock.release() }
}

/**
 * Exercise the real Positronic control writer and wake fence. The wake fixture
 * has no lanes, so it reaches the unknown-lane check when the fence is down.
 * Remove any control record the probe wrote before the next adoption.
 */
async function probes(): Promise<{ control: string; wake: string }> {
  const stateBefore = await exists(state())
  const [control, wake] = await Promise.all([
    positronic('stop', '--run', 'run-one', '--instance', 'sample'),
    positronic('wake', '--folder', box.dispatcher, '--lane', 'night'),
  ])
  if (control.code === 0) {
    const written = control.stdout.trim().split(/\s+/).find(word => word.startsWith(state()))
    if (!stateBefore) await rm(state(), { recursive: true, force: true })
    else if (written !== undefined) await rm(written, { force: true })
  }
  const fenced = (run: Run): boolean => run.code === 1 && run.stderr.includes('is fenced for cutover')
  const unknownLane = wake.code === 1 && wake.stderr.includes('Unknown lane; fix: reconcile jobs with ')
  return {
    control: control.code === 0 ? 'accepted' : fenced(control) ? 'fenced' : `refused: ${control.stderr.trim()}`,
    wake: fenced(wake) ? 'fenced' : unknownLane ? 'unknown lane' : `unexpected exit ${String(wake.code)}: ${wake.stderr.trim()}`,
  }
}

/** Everything that says who owns the instance, and whether the queue or source moved. */
async function owner(): Promise<Record<string, unknown>> {
  const marker = await readFile(join(box.folder, '.positronic-version'), 'utf8').catch(() => null)
  return {
    fence: await exists(fencePath('sample', box.env, box.home)),
    marker: marker?.trim() ?? null,
    newState: await exists(state()),
    registered: (await readInstanceList(box.home, box.env)).instances.map(({ name }) => name),
    source: await hashes(join(box.folder, 'var')),
    queue: await readFile(join(box.folder, 'queue.json'), 'utf8'),
    ...await probes(),
  }
}

const original = async (): Promise<Record<string, unknown>> => ({
  fence: false,
  marker: null,
  newState: false,
  registered: [],
  source: await hashes(join(fixture, 'var')),
  queue: await readFile(join(fixture, 'queue.json'), 'utf8'),
  control: 'accepted',
  wake: 'unknown lane',
})

/** The cause is gone: the same command adopts once, and a repeat claims nothing more. */
async function expectCleanAdoption(): Promise<void> {
  const first = await adoptCli()
  expect(first.code, first.stderr).toBe(0)
  const release = (await readFile(join(box.folder, '.positronic-version'), 'utf8')).trim()
  const adopted = { ...await original(), marker: release, newState: true, registered: ['sample'] }
  expect(await owner()).toEqual(adopted)
  expect(await hashes(state())).toEqual(await hashes(join(fixture, 'var')))

  expect((await adoptCli()).code).toBe(0)
  expect(await owner()).toEqual(adopted)
}

// Root reads and writes past file modes, so nothing would be refused.
const asUser = it.skipIf(process.getuid?.() === 0)

asUser('fence: a fence it cannot raise changes nothing', async () => {
  const cutover = join(box.stateHome, 'positronic/machine/cutover')
  await mkdir(cutover, { recursive: true })
  expect(await owner()).toEqual(await original())
  await chmod(cutover, 0o555)

  const failed = await adoptCli()
  await chmod(cutover, 0o755)

  expect(failed.code).toBe(1)
  expect(failed.stderr).toContain('EACCES')
  expect(await owner()).toEqual(await original())
  await expectCleanAdoption()
}, 120_000)

asUser('snapshot: a copy that fails after the fence lifts the fence and leaves no new state', async () => {
  await mkdir(join(box.stateHome, 'positronic/machine/cutover'), { recursive: true })
  await mkdir(join(box.stateHome, 'positronic/machine/locks'), { recursive: true })
  expect(await owner()).toEqual(await original())
  await chmod(join(box.stateHome, 'positronic'), 0o555)

  const failed = await adoptCli()
  await chmod(join(box.stateHome, 'positronic'), 0o755)

  expect(failed.code).toBe(1)
  expect(failed.stderr).toMatch(/EACCES[^]*positronic\/sample/)
  expect(await owner()).toEqual(await original())
  await expectCleanAdoption()
}, 120_000)

asUser('enable: a release marker it cannot write removes the copied state and lifts the fence', async () => {
  expect(await owner()).toEqual(await original())
  await chmod(box.folder, 0o555)

  const failed = await adoptCli()
  await chmod(box.folder, 0o755)

  expect(failed.code).toBe(1)
  expect(failed.stderr).toMatch(/EACCES[^]*positronic-version/)
  expect(await readdir(box.folder)).not.toContain('.positronic-version')
  expect(await owner()).toEqual(await original())
  await expectCleanAdoption()
}, 120_000)

it('register: a busy instance list after the marker is written removes the marker and copied state', async () => {
  expect(await owner()).toEqual(await original())
  const release = await holdInstanceList()

  const failed = await adoptCli().finally(release)

  expect(failed.code).toBe(1)
  expect(failed.stderr).toContain('Machine instance list is busy')
  expect(await owner()).toEqual(await original())
  await expectCleanAdoption()
}, 120_000)

it('killed while it registers: the CLI stays fenced until a rerun registers once', async () => {
  expect(await owner()).toEqual(await original())
  const release = await holdInstanceList()
  const { child, done } = start(['init', '--adopt', box.folder, '--backup', fixture])
  try {
    // The marker is the last write before registration, which waits on the held lock.
    const deadline = Date.now() + 30_000
    while (!await exists(join(box.folder, '.positronic-version'))) {
      if (Date.now() > deadline) throw new Error(`the release marker never appeared: ${(await done).stderr}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    child.kill('SIGKILL')
    expect((await done).signal).toBe('SIGKILL')
  } finally {
    await release()
  }

  const marker = (await readFile(join(box.folder, '.positronic-version'), 'utf8')).trim()
  // SIGKILL bypasses cleanup. The fence still blocks the CLI and registration has not completed.
  expect(await owner()).toEqual({ ...await original(), fence: true, marker, newState: true, control: 'fenced', wake: 'fenced' })
  expect(await hashes(state())).toEqual(await hashes(join(fixture, 'var')))

  const rerun = await adoptCli()
  expect(rerun.code, rerun.stderr).toBe(0)
  expect(rerun.stdout).toContain('cleared a stale cutover fence for sample')
  const adopted = { ...await original(), marker, newState: true, registered: ['sample'] }
  expect(await owner()).toEqual(adopted)
  expect(await hashes(state())).toEqual(await hashes(join(fixture, 'var')))
  expect((await adoptCli()).code).toBe(0)
  expect(await owner()).toEqual(adopted)
}, 120_000)
