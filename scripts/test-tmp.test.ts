import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { closeSync, existsSync, openSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { NEEDED_BYTES, prepareTestTmp, type Machine } from './test-tmp.js'

let scratch = ''
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'tt-')) })
afterEach(async () => { await rm(scratch, { recursive: true, force: true }) })

const roomy = (): Machine => ({ shm: scratch, memAvailable: () => NEEDED_BYTES + 1, pid: process.pid })

it('points TMPDIR at a per-process RAM folder and restores it on removal', () => {
  const env: NodeJS.ProcessEnv = { TMPDIR: '/before' }
  const made = prepareTestTmp(env, roomy())
  const folder = join(scratch, `positronic-tests-${process.pid}`)
  expect(env.TMPDIR).toBe(folder)
  expect(existsSync(folder)).toBe(true)
  expect(made.note).toBeNull()
  made.remove()
  expect(existsSync(folder)).toBe(false)
  expect(env.TMPDIR).toBe('/before')
})

it('keeps the normal temporary folder and says so in one line when memory is short', () => {
  const env: NodeJS.ProcessEnv = {}
  const made = prepareTestTmp(env, { ...roomy(), memAvailable: () => NEEDED_BYTES })
  expect(env.TMPDIR).toBeUndefined()
  expect(existsSync(join(scratch, `positronic-tests-${process.pid}`))).toBe(false)
  expect(made.note).toMatch(/MemAvailable/)
  expect(made.note).not.toContain('\n')
})

it('keeps the normal temporary folder when memory cannot be read', () => {
  const env: NodeJS.ProcessEnv = {}
  expect(prepareTestTmp(env, { ...roomy(), memAvailable: () => null }).note).toMatch(/MemAvailable/)
  expect(env.TMPDIR).toBeUndefined()
})

it('changes nothing and says nothing where there is no RAM folder, as on a Mac', () => {
  const env: NodeJS.ProcessEnv = {}
  const made = prepareTestTmp(env, { ...roomy(), shm: join(scratch, 'absent') })
  expect(env.TMPDIR).toBeUndefined()
  expect(made.note).toBeNull()
})

it('puts the folder where POSITRONIC_TEST_TMP says, whatever the memory', async () => {
  const chosen = join(scratch, 'chosen')
  const env: NodeJS.ProcessEnv = { POSITRONIC_TEST_TMP: chosen }
  const made = prepareTestTmp(env, { ...roomy(), shm: join(scratch, 'absent'), memAvailable: () => 0 })
  expect(env.TMPDIR).toBe(join(chosen, `positronic-tests-${process.pid}`))
  made.remove()
  expect(existsSync(chosen)).toBe(true)
})

it('removes folders whose process is gone and leaves every other one', async () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  const dead = join(scratch, `positronic-tests-${gone}`)
  const alive = join(scratch, `positronic-tests-${process.ppid}`)
  const other = join(scratch, `elsewhere-tests-${gone}`)
  for (const folder of [dead, alive, other]) await mkdir(folder)
  prepareTestTmp({}, { ...roomy(), memAvailable: () => 0 })
  expect([dead, alive, other].map(existsSync)).toEqual([false, true, true])
})

// Who uses a folder is read from /proc; a Mac has none, and no RAM folder to protect.
const onLinux = it.skipIf(!existsSync('/proc/self/environ'))

const idle = 'setInterval(() => {}, 1000)'
const hold = async (args: string[], options: SpawnOptions): Promise<ChildProcess> => {
  const child = spawn(process.execPath, args, options)
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject))
  return child
}
const end = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return
  const ended = new Promise(resolve => child.once('exit', resolve))
  child.kill('SIGKILL')
  await ended
}

const uses: Array<[string, (folder: string) => Promise<ChildProcess>]> = [
  ['its environment', folder => hold(['-e', idle], { env: { HOME: join(folder, 'home') } })],
  ['an argument', folder => hold(['-e', idle, '--', join(folder, 'log')], { env: {} })],
  ['its working directory', folder => hold(['-e', idle], { env: {}, cwd: folder })],
  ['an open file', async folder => {
    const file = openSync(join(folder, 'log'), 'a')
    try { return await hold(['-e', idle], { env: {}, stdio: ['ignore', file, 'ignore'] }) } finally { closeSync(file) }
  }],
]

for (const [what, use] of uses) {
  onLinux(`keeps a dead run's folder while a process uses it through ${what}, and removes it afterwards`, async () => {
    const folder = join(scratch, `positronic-tests-${spawnSync(process.execPath, ['-e', '']).pid}`)
    await mkdir(folder)
    const sweep = () => prepareTestTmp({}, { ...roomy(), memAvailable: () => 0 })
    const user = await use(folder)
    try {
      sweep()
      expect(existsSync(folder)).toBe(true)
    } finally {
      await end(user)
    }
    sweep()
    expect(existsSync(folder)).toBe(false)
  })
}

onLinux('does not take over or remove a folder under its own name that a process still uses', async () => {
  const old = join(scratch, `positronic-tests-${process.pid}`)
  await mkdir(old)
  const user = await hold(['-e', idle], { env: {}, cwd: old })
  try {
    const env: NodeJS.ProcessEnv = {}
    const made = prepareTestTmp(env, roomy())
    expect(env.TMPDIR).not.toBe(old)
    expect(env.TMPDIR?.startsWith(`${old}-`)).toBe(true)
    made.remove()
    expect(existsSync(env.TMPDIR ?? old)).toBe(true)
    expect(existsSync(old)).toBe(true)
  } finally {
    await end(user)
  }
})

// The real entry point: a Vitest run of its own, with this module as its global setup.
async function project(body: string): Promise<{ args: string[]; report: string; base: string }> {
  const root = join(scratch, 'project')
  const base = join(scratch, 'base')
  const report = join(scratch, 'report')
  await mkdir(root)
  const setup = join(dirname(fileURLToPath(import.meta.url)), 'test-tmp.ts')
  await writeFile(join(root, 'vitest.config.mjs'), `export default { test: { globals: true, include: ['*.test.js'], testTimeout: 60000, globalSetup: [${JSON.stringify(setup)}] } }\n`)
  await writeFile(join(root, 'a.test.js'), `
    import { mkdtempSync, writeFileSync } from 'node:fs'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    test('t', async () => {
      writeFileSync(${JSON.stringify(report)}, mkdtempSync(join(tmpdir(), 'x-')))
      ${body}
    })\n`)
  const vitest = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs')
  return { args: [vitest, 'run', '--root', root, '--config', join(root, 'vitest.config.mjs')], report, base }
}

it('leaves no folder behind after a failed run', async () => {
  const { args, report, base } = await project('expect(1).toBe(2)')
  const run = spawnSync(process.execPath, args, { env: { ...process.env, POSITRONIC_TEST_TMP: base }, encoding: 'utf8', timeout: 45_000 })
  expect(run.status, run.stderr).toBe(1)
  const folder = join(base, `positronic-tests-${run.pid}`)
  expect(dirname(await readFile(report, 'utf8'))).toBe(folder)
  expect(existsSync(folder)).toBe(false)
})

onLinux('keeps the folder after SIGTERM while a child still writes, and the next run removes it', async () => {
  const pidFile = join(scratch, 'writer')
  const writer = "const { appendFileSync } = require('node:fs'); setInterval(() => appendFileSync(process.argv[1], '.'), 20)"
  const { args, report, base } = await project(`
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}, join(tmpdir(), 'log')], { detached: true, stdio: 'ignore' })
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
    await new Promise(resolve => setTimeout(resolve, 5000))`)
  const run = spawn(process.execPath, args, { env: { ...process.env, POSITRONIC_TEST_TMP: base }, stdio: 'ignore' })
  const ended = new Promise(resolve => run.once('exit', resolve))
  const folder = join(base, `positronic-tests-${run.pid}`)
  const log = join(folder, 'log')
  const sweep = () => prepareTestTmp({ POSITRONIC_TEST_TMP: base }, roomy())
  let writing = 0
  try {
    await expect.poll(() => existsSync(log), { timeout: 30_000 }).toBe(true)
    writing = Number(await readFile(pidFile, 'utf8'))
    expect(dirname(await readFile(report, 'utf8'))).toBe(folder)
    run.kill('SIGTERM')
    await ended
    const size = statSync(log).size
    await expect.poll(() => statSync(log).size).toBeGreaterThan(size)
    sweep().remove()
    expect(existsSync(log)).toBe(true)
    process.kill(writing, 'SIGKILL')
    // The orphaned worker ends on its own time; the folder goes at the first sweep after it.
    await expect.poll(() => { sweep().remove(); return existsSync(folder) }, { timeout: 30_000, interval: 250 }).toBe(false)
    writing = 0
  } finally {
    if (writing > 0) try { process.kill(writing, 'SIGKILL') } catch {}
    if (run.exitCode === null && run.signalCode === null) run.kill('SIGKILL')
  }
}, 90_000)

onLinux('keeps the folder of a finished run while a child it left behind lives, and says which', async () => {
  const pidFile = join(scratch, 'left')
  const { args, base } = await project(`
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(idle)}], { detached: true, stdio: 'ignore' })
    child.unref()
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))`)
  let left = 0
  try {
    const run = spawnSync(process.execPath, args, { env: { ...process.env, POSITRONIC_TEST_TMP: base }, encoding: 'utf8', timeout: 45_000 })
    left = Number(await readFile(pidFile, 'utf8'))
    const folder = join(base, `positronic-tests-${run.pid}`)
    expect(run.status, run.stderr).toBe(0)
    expect(existsSync(folder)).toBe(true)
    expect(run.stderr).toMatch(new RegExp(`test temp: kept .*\\b${left}\\b`))
    process.kill(left, 'SIGKILL')
    left = 0
    await expect.poll(() => { prepareTestTmp({ POSITRONIC_TEST_TMP: base }, roomy()).remove(); return existsSync(folder) }).toBe(false)
  } finally {
    if (left > 0) try { process.kill(left, 'SIGKILL') } catch {}
  }
}, 60_000)
