import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { questions, writeConfig } from '../src/install-config.js'
import { scheduledChecks, StoppedEarly } from '../src/release-handover.js'

/**
 * Three stand-in releases, each a real process that uses the real handover module. Release `a` moves
 * to `b`, and `b` to `c`; `c` waits for a stop signal as a scheduler does. Each logs its pid, its
 * parent and the note it was handed.
 */
async function releases(bootstrap = false) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-handover-')), log = join(root, 'log.jsonl')
  const module = JSON.stringify(pathToFileURL(resolve('apps/cli/src/release-handover.ts')).href)
  const release = (name: string, then: string) => writeFile(join(root, `${name}.mts`), `
import { appendFileSync } from 'node:fs'
import { restartOn, stopSignal, takeHandover } from ${module}
const { note, firedAt } = takeHandover()
const say = (what: object) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: '${name}', pid: process.pid, parent: process.ppid, args: process.argv.slice(2), ...what }) + '\\n')
say({ note, firedAt: firedAt < 9 ? firedAt : 'now', left: Object.keys(process.env).filter(key => key.startsWith('POSITRONIC_SCHEDULE_')) })
${then}
`)
  const path = (name: string) => JSON.stringify(join(root, `${name}.mts`))
  await release('a', `process.exitCode = await restartOn(${path('b')}, { note: 'a to b', firedAt: 7 })`)
  await release('b', `process.exitCode = await restartOn(${path('c')}, { note: 'b to c', firedAt: 7 })`)
  await release('c', bootstrap ? `setInterval(() => {}, 1000); say({ ready: true })` : `const { signal } = stopSignal(); const wait = setInterval(() => {}, 1000)
signal.addEventListener('abort', () => setTimeout(() => { process.exitCode = 3; say({ stopped: true }); clearInterval(wait) }, 300))
say({ ready: true })`)
  const lines = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  return { root, lines }
}

it.each(['group', 'supervisor', 'supervisor during child bootstrap'])('moves a start across releases with one supervisor and forwards a stop sent to the %s', async (target) => {
  const bootstrap = target === 'supervisor during child bootstrap'
  const { root, lines } = await releases(bootstrap)
  const child = spawn(process.execPath, [join(root, 'a.mts'), 'schedule', 'run'], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href}` } })
  const ended = new Promise<number | null>(done => child.once('exit', code => done(code)))
  try {
    await expect.poll(async () => (await lines()).length, { timeout: 20_000 }).toBe(4)
    const started = (await lines()).slice(0, 3)
    expect(started.map(({ name, note, firedAt, args, left }) => ({ name, note, firedAt, args, left }))).toEqual([
      { name: 'a', note: undefined, firedAt: 'now', args: ['schedule', 'run'], left: [] },
      { name: 'b', note: 'a to b', firedAt: 7, args: ['schedule', 'run'], left: [] },
      { name: 'c', note: 'b to c', firedAt: 7, args: ['schedule', 'run'], left: [] },
    ])
    expect(started.map(line => line['parent'])).toEqual([process.pid, child.pid, child.pid])
    // The service manager signals the whole group, and the supervisor passes its own signal on: `c` gets two.
    if (target === 'group') process.kill(started[2]!['pid'] as number, 'SIGTERM')
    child.kill('SIGTERM')
    if (!bootstrap) {
      await expect.poll(async () => (await lines()).at(-1)?.['stopped'], { timeout: 5000 }).toBe(true)
      expect((await lines()).at(-1)).toMatchObject({ name: 'c', stopped: true })
    } else {
      await expect.poll(() => child.exitCode, { timeout: 5000 }).not.toBeNull()
    }
    expect(await ended).toBe(3)
  } finally {
    const active = (await lines()).find(line => line['ready'] === true)
    if (active && child.exitCode === null) {
      try { process.kill(active['pid'] as number, 'SIGKILL') } catch { /* Already gone. */ }
    }
    child.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  }
}, 40_000)

it('opens no run when the stop signal came during its release check, and carries a note to one run only', async () => {
  const abort = new AbortController()
  let released = 0
  const check = scheduledChecks('/unused', 'a to b.', abort.signal, async () => ({ note: 'offline.', release: async () => { released += 1 } }))
  expect((await check()).note).toBe('a to b. offline.')
  expect((await check()).note).toBe('offline.')
  expect(released).toBe(0)
  abort.abort()
  await expect(check()).rejects.toBeInstanceOf(StoppedEarly)
  expect(released).toBe(1)
})

it.each([
  [1, 'direct', 'SIGTERM'], [3, 'direct', 'SIGINT'], [1, 'handover', 'SIGTERM'], [3, 'handover', 'SIGINT'],
] as const)('handles startup config read %i (%s, %s)', async (read, start, signal) => {
  // The CLI reads its config by real path, and a Mac's temp folder is a symlink: the preload must match it.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'positronic-early-signal-')))
  const configPath = join(root, 'positronic.config.json')
  const preload = join(root, 'delay-config.mjs')
  const answers = ['nova', root, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, root)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await writeFile(preload, `
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
const readFile = fs.readFile
let reads = 0
fs.readFile = async (path, ...args) => {
  if (path === ${JSON.stringify(configPath)} && ++reads === ${read}) {
    process.stdout.write('reading config\\n')
    await new Promise(resolve => process.stdin.once('data', resolve))
    process.stdin.pause()
  }
  return readFile(path, ...args)
}
syncBuiltinESMExports()
`)
  const cli = resolve('apps/cli/src/bin.ts')
  const supervisor = join(root, 'supervisor.mts')
  const module = pathToFileURL(resolve('apps/cli/src/release-handover.ts')).href
  await writeFile(supervisor, `
import { restartOn } from ${JSON.stringify(module)}
process.exitCode = await restartOn(${JSON.stringify(cli)}, { firedAt: Date.now() })
`)
  const child = spawn(process.execPath, [start === 'direct' ? cli : supervisor, 'schedule', 'run', '--folder', root, '--lane', 'night'], {
    env: { ...process.env, HOME: root, XDG_STATE_HOME: join(root, 'state'),
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href} --import ${pathToFileURL(preload).href}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const ended = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
  let stdout = ''
  child.stdout.on('data', chunk => { stdout += String(chunk) })
  try {
    await expect.poll(() => stdout, { timeout: 15_000 }).toContain('reading config')
    child.kill(signal)
    // Keep the read pending while the child receives the signal.
    await new Promise(resolve => setTimeout(resolve, 100))
    child.stdin.end('continue')
    expect(await ended).toEqual({ code: 3, signal: null })
    expect(stdout).toContain(`Stopped by ${signal}`)
    expect(await readdir(join(root, 'state', 'positronic', 'nova', 'runs')).catch(() => [])).toEqual([])
  } finally {
    child.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  }
}, 25_000)
