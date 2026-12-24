import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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

it('leaves no folder behind after SIGTERM', async () => {
  const { args, report, base } = await project('await new Promise(resolve => setTimeout(resolve, 45000))')
  const run = spawn(process.execPath, args, { env: { ...process.env, POSITRONIC_TEST_TMP: base }, stdio: 'ignore' })
  const ended = new Promise(resolve => run.once('exit', resolve))
  try {
    await expect.poll(() => existsSync(report), { timeout: 30_000 }).toBe(true)
    const folder = join(base, `positronic-tests-${run.pid}`)
    await expect.poll(async () => dirname(await readFile(report, 'utf8'))).toBe(folder)
    run.kill('SIGTERM')
    await ended
    expect(existsSync(folder)).toBe(false)
  } finally {
    if (run.exitCode === null && run.signalCode === null) run.kill('SIGKILL')
  }
})
