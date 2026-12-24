import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { scheduledChecks, StoppedEarly } from '../src/release-handover.js'

/**
 * Three stand-in releases, each a real process that uses the real handover module. Release `a` moves
 * to `b`, and `b` to `c`; `c` waits for a stop signal as a scheduler does. Each logs its pid, its
 * parent and the note it was handed.
 */
async function releases() {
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
  await release('c', `const signal = stopSignal(); const wait = setInterval(() => {}, 1000)
signal.addEventListener('abort', () => setTimeout(() => { process.exitCode = 3; say({ stopped: true }); clearInterval(wait) }, 300))`)
  const lines = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  return { root, lines }
}

it('moves a start across releases with one supervisor, its arguments and each note, and passes on a stop', async () => {
  const { root, lines } = await releases()
  const child = spawn(process.execPath, [join(root, 'a.mts'), 'schedule', 'run'], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href}` } })
  const ended = new Promise<number | null>(done => child.once('exit', code => done(code)))
  try {
    await expect.poll(async () => (await lines()).length, { timeout: 20_000 }).toBe(3)
    const started = await lines()
    expect(started.map(({ name, note, firedAt, args, left }) => ({ name, note, firedAt, args, left }))).toEqual([
      { name: 'a', note: undefined, firedAt: 'now', args: ['schedule', 'run'], left: [] },
      { name: 'b', note: 'a to b', firedAt: 7, args: ['schedule', 'run'], left: [] },
      { name: 'c', note: 'b to c', firedAt: 7, args: ['schedule', 'run'], left: [] },
    ])
    expect(started.map(line => line['parent'])).toEqual([process.pid, child.pid, child.pid])
    // The service manager signals the whole group, and the supervisor passes its own signal on: `c` gets two.
    process.kill(started[2]!['pid'] as number, 'SIGTERM')
    child.kill('SIGTERM')
    expect(await ended).toBe(3)
    expect((await lines()).at(-1)).toMatchObject({ name: 'c', stopped: true })
  } finally {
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
