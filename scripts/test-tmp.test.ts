import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { project } from './test-tmp-fixture.js'
import { NEEDED_BYTES, prepareTestTmp, type Machine } from './test-tmp.js'

let scratch = ''
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'tt-')) })
afterEach(async () => { await rm(scratch, { recursive: true, force: true }) })

const coordinator = 101
const gone = 102
const observer = 103

const noProcesses: Machine['processes'] = {
  alive: pid => pid === coordinator,
  list: () => [],
  text: () => '',
  link: () => '',
}

const roomy = (processes = noProcesses): Machine => ({
  shm: scratch, memAvailable: () => NEEDED_BYTES + 1, pid: coordinator, processes,
})

it('points TMPDIR at a per-process RAM folder and restores it on removal', () => {
  const env: NodeJS.ProcessEnv = { TMPDIR: '/before' }
  const made = prepareTestTmp(env, roomy())
  const folder = join(scratch, `positronic-tests-${coordinator}`)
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
  expect(existsSync(join(scratch, `positronic-tests-${coordinator}`))).toBe(false)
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
  const chosen = join(scratch, 'chosen', 'nested')
  const env: NodeJS.ProcessEnv = { POSITRONIC_TEST_TMP: chosen }
  const made = prepareTestTmp(env, { ...roomy(), shm: join(scratch, 'absent'), memAvailable: () => 0 })
  expect(env.TMPDIR).toBe(join(chosen, `positronic-tests-${coordinator}`))
  made.remove()
  expect(existsSync(chosen)).toBe(true)
})

it('keeps inherited TMPDIR when mkdir returns persistent ENOENT under an existing parent', () => {
  const base = join(scratch, 'uncreatable')
  const script = `
    import assert from 'node:assert/strict'
    import { createRequire, syncBuiltinESMExports } from 'node:module'
    import setup from ${JSON.stringify(new URL('./test-tmp.ts', import.meta.url).href)}
    const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')
    const original = fs.mkdirSync
    let attempts = 0
    fs.mkdirSync = ((path, options) => {
      if (path !== process.env.POSITRONIC_TEST_TMP) return original(path, options)
      attempts++
      assert.ok(typeof options !== 'object' || !options?.recursive)
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }) as typeof fs.mkdirSync
    syncBuiltinESMExports()
    const inherited = process.env.TMPDIR
    setup()()
    assert.equal(attempts, 1)
    assert.equal(process.env.TMPDIR, inherited)
  `
  const run = spawnSync(process.execPath, ['--input-type=module-typescript', '-e', script], {
    env: { ...process.env, POSITRONIC_TEST_TMP: base, TMPDIR: scratch },
    encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
  expect(run.stderr.trim()).toBe(`test temp: normal folder, cannot write ${base} (ENOENT)`)
})

it('removes folders whose process is gone and leaves every other one', async () => {
  const dead = join(scratch, `positronic-tests-${gone}`)
  const live = join(scratch, `positronic-tests-${coordinator}`)
  const other = join(scratch, `elsewhere-tests-${gone}`)
  for (const folder of [dead, live, other]) await mkdir(folder)
  prepareTestTmp({}, { ...roomy(), memAvailable: () => 0 })
  expect([dead, live, other].map(existsSync)).toEqual([false, true, true])
})

const reference = (entry: string, value: string): Machine['processes'] => ({
  ...noProcesses,
  list: path => path === '/proc' ? [String(observer)] : ['1', '2'],
  text: path => path === `/proc/${observer}/${entry}` ? value : '',
  link: path => path === `/proc/${observer}/${entry}` ? value : '',
})

it.each([
  ['environment', 'environ'],
  ['arguments', 'cmdline'],
  ['working directory', 'cwd'],
  ['open file descriptors', 'fd/2'],
] as const)('keeps a dead run folder while a process references it through %s', async (_, entry) => {
  const folder = join(scratch, `positronic-tests-${gone}`)
  await mkdir(folder)
  const sweep = (processes: Machine['processes']) =>
    prepareTestTmp({}, { ...roomy(processes), memAvailable: () => 0 })

  sweep(reference(entry, folder + '-different'))
  expect(existsSync(folder)).toBe(false)
  await mkdir(folder)
  const log = join(folder, 'log')
  const references = {
    environ: `PATH=/usr/bin\0TMPDIR=${folder}\0`,
    cmdline: `node\0script.ts\0${log}\0`,
    cwd: folder,
    'fd/2': log,
  }
  sweep(reference(entry, references[entry]))
  expect(existsSync(folder)).toBe(true)
  sweep(noProcesses)
  expect(existsSync(folder)).toBe(false)
})

it('skips unreadable process entries and descriptors while checking for users', () => {
  const env: NodeJS.ProcessEnv = {}
  const folder = join(scratch, `positronic-tests-${coordinator}`)
  const processes: Machine['processes'] = {
    ...noProcesses,
    list: path => {
      if (path === '/proc') return [String(coordinator), String(gone), String(observer)]
      if (path === `/proc/${observer}/fd`) return ['1', '2']
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    },
    text: () => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }) },
    link: path => {
      if (path === `/proc/${observer}/fd/2`) return join(folder, 'log')
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    },
  }
  const made = prepareTestTmp(env, roomy(processes))
  expect(env.TMPDIR).toBe(folder)
  expect(made.remove()).toEqual([observer])
  expect(existsSync(folder)).toBe(true)
  prepareTestTmp({}, { ...roomy(), memAvailable: () => 0, processes: { ...noProcesses, alive: () => false } })
  expect(existsSync(folder)).toBe(false)
})

it('uses a fresh folder when another process still uses the one with its PID', async () => {
  const old = join(scratch, `positronic-tests-${coordinator}`)
  await mkdir(old)
  const env: NodeJS.ProcessEnv = {}
  const made = prepareTestTmp(env, roomy(reference('cwd', old)))
  const fresh = env.TMPDIR ?? ''
  expect(fresh).toMatch(/-\w+$/)
  expect(fresh.startsWith(`${old}-`)).toBe(true)
  expect(existsSync(fresh)).toBe(true)
  expect(made.remove()).toEqual([])
  expect(existsSync(fresh)).toBe(false)
  expect(existsSync(old)).toBe(true)
})

it('leaves no folder behind after a failed run', async () => {
  const { args, report, base } = await project(scratch, 'expect(1).toBe(2)')
  const run = spawnSync(process.execPath, args, { env: { ...process.env, POSITRONIC_TEST_TMP: base }, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL' })
  expect(run.status, run.stderr).toBe(1)
  const folder = join(base, `positronic-tests-${run.pid}`)
  expect(dirname(await readFile(report, 'utf8'))).toBe(folder)
  expect(existsSync(folder)).toBe(false)
})
