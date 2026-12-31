import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { questions, writeConfig } from '../src/install-config.js'
import { jobFiles } from '../src/scheduler-files.js'

/**
 * a windowed lane's scheduled fire boots the daemon through
 * `positronic schedule run`, the command a weekly lane's fire runs, and an early start
 * by hand is that window's run, which the fire joins instead of making a second one.
 * Every case runs the real CLI entry in a child process on the wall clock, with
 * scratch HOME and XDG state and a stub herdr on PATH.
 */
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const cli = join(repo, 'apps/cli/src/bin.ts')
const hhmm = (date: Date) => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`

type Box = { scratch: string; folder: string; state: string; env: NodeJS.ProcessEnv }

async function instance(at: Date, until: Date, refill = true): Promise<Box> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-night-boot-'))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state'), bin = join(scratch, 'bin')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(bin)])
  await writeFile(join(bin, 'herdr'), `#!/bin/sh
case "$*" in
  *"agent get"*) echo '{"result":{"agent":{"agent_status":"idle"}}}' ;;
  *) echo '{"result":{}}' ;;
esac
`, { mode: 0o755 })
  for (const tool of ['gh', 'systemctl']) await writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push(refill ? { name: 'night', at: hhmm(at), until: hhmm(until), on: true, refill: true } : { name: 'night', at: hhmm(at), until: hhmm(until), on: true })
  await writeConfig(config)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: join(scratch, 'config'),
    XDG_DATA_HOME: join(scratch, 'data'),
    XDG_RUNTIME_DIR: join(scratch, 'runtime'),
    XDG_CACHE_HOME: join(scratch, 'cache'),
    PATH: `${bin}:${process.env.PATH ?? ''}`,
  }
  return { scratch, folder, state, env }
}

function positronic(box: Box, ...args: string[]): { child: ChildProcess; output: () => string; exit: Promise<number | null> } {
  const child = spawn(process.execPath, ['--import', 'tsx', cli, 'schedule', 'run', '--folder', box.folder, '--lane', 'night', ...args], {
    cwd: repo, env: box.env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let text = ''
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { text += chunk })
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { text += chunk })
  const exit = new Promise<number | null>((done) => child.once('close', (code) => done(code)))
  return { child, output: () => text, exit }
}

const runs = (box: Box) => readdir(join(box.state, 'positronic', 'nova', 'runs')).catch(() => [] as string[])

async function until(condition: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    if (await condition()) return true
    await new Promise((done) => setTimeout(done, 100))
  }
  return condition()
}

async function stop(process: ReturnType<typeof positronic>): Promise<number | null> {
  if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
  return Promise.race([process.exit, new Promise<'hung'>((done) => setTimeout(() => done('hung'), 15_000))]).then((code) => {
    if (code === 'hung') { process.child.kill('SIGKILL'); throw new Error(`schedule run did not stop on SIGTERM: ${process.output()}`) }
    return code
  })
}

it('writes the windowed lane job to run positronic schedule run, as a weekly lane does', async () => {
  const box = await instance(new Date(), new Date(Date.now() + 3 * 3_600_000))
  try {
    const config = JSON.parse(await readFile(join(box.folder, 'positronic.config.json'), 'utf8')) as Parameters<typeof jobFiles>[0]
    const lane = config.lanes.find((value) => value.name === 'night')!
    for (const platform of ['linux', 'darwin'] as const) {
      const text = Object.values(jobFiles(config, lane, '/node', '/cli.mjs', platform)).join('\n')
      expect(text).not.toContain('wake')
      expect(text).not.toMatch(/Restart=|KeepAlive/)
      expect(text).toMatch(platform === 'linux' ? /ExecStart="\/node" "\/cli\.mjs" "schedule" "run" "--folder" ".*" "--lane" "night"/ : /<string>schedule<\/string><string>run<\/string>/)
    }
  } finally { await rm(box.scratch, { recursive: true, force: true }) }
})

it('boots the daemon from the scheduled fire, and a second fire in the window starts nothing', async () => {
  const now = new Date()
  const box = await instance(new Date(now.getTime() - 5 * 60_000), new Date(now.getTime() + 3 * 3_600_000))
  const fire = positronic(box)
  try {
    expect(await until(() => /Lane night running as \S+-night\./.test(fire.output()), 20_000), fire.output()).toBe(true)
    const [run] = await runs(box)
    expect(await readFile(join(box.state, 'positronic', 'nova', 'runs', run!, 'log.jsonl'), 'utf8')).toContain('"kind":"run.claimed"')
    const again = positronic(box)
    expect(await again.exit, again.output()).toBe(0)
    expect(again.output()).toMatch(new RegExp(`^Lane night already runs as ${run} under pid ${fire.child.pid}; this start joins it\\.\\n$`))
    expect(await runs(box)).toEqual([run])
    expect(await stop(fire)).toBe(3)
    expect(fire.output()).toContain(`Lane night run ${run} stopped by signal SIGTERM`)
  } finally {
    await stop(fire).catch(() => undefined)
    await rm(box.scratch, { recursive: true, force: true })
  }
}, 60_000)

it('logs a stuck report once until it clears and stops when its run log is replaced', async () => {
  const now = Date.now()
  const box = await instance(new Date(now - 5 * 60_000), new Date(now + 3 * 3_600_000))
  const fire = positronic(box)
  try {
    expect(await until(() => /Lane night running as \S+-night\./.test(fire.output()), 20_000), fire.output()).toBe(true)
    const [run] = await runs(box)
    const root = join(box.state, 'positronic', 'nova')
    const log = join(root, 'runs', run!, 'log.jsonl')
    const queue = join(root, 'chat-reports')
    const waiting = join(queue, 'waiting')
    const stuck = join(waiting, 'stuck.json')
    const report = JSON.stringify({ version: 1, body: 'Task report', at: now })
    const flushFaults = async () => (await readFile(log, 'utf8')).split('\n').filter(line =>
      line.includes('"kind":"daemon.fault_observed"') && line.includes('"operation":"chat report flush"'))
    const sent = async (name: string) => (await readFile(join(queue, 'sent', name), 'utf8').catch(() => '')) === report

    await mkdir(stuck, { recursive: true })
    expect(await until(async () => (await flushFaults()).length === 1, 10_000)).toBe(true)
    await writeFile(join(waiting, 'readable.json'), report)
    expect(await until(() => sent('readable.json'), 10_000)).toBe(true)

    // A successful flush re-arms the diagnostic for the same failure.
    await rename(stuck, join(queue, 'unreadable'))
    await writeFile(stuck, report)
    expect(await until(() => sent('stuck.json'), 10_000)).toBe(true)
    expect(await flushFaults()).toHaveLength(1)
    await mkdir(stuck)
    expect(await until(async () => (await flushFaults()).length === 2, 10_000)).toBe(true)
    expect(await flushFaults()).toEqual([
      expect.stringContaining('stuck.json'), expect.stringContaining('stuck.json'),
    ])

    // A different unreadable report forces a new fault write on the replaced log.
    await rename(stuck, join(queue, 'still-unreadable'))
    const moved = `${log}.moved`
    const original = await readFile(log, 'utf8')
    await rename(log, moved)
    await writeFile(log, original)
    await mkdir(join(waiting, 'another.json'))
    expect(await until(() => fire.child.exitCode !== null, 10_000), fire.output()).toBe(true)
    expect(await fire.exit).toBe(6)
    expect(fire.output()).toContain('another file has taken its place')
    expect(fire.output()).toContain('stopped on a daemon fault')
    expect(await readFile(log, 'utf8')).toBe(original)
    expect(await readFile(moved, 'utf8')).toContain(original)
  } finally {
    await stop(fire).catch(() => undefined)
    await rm(box.scratch, { recursive: true, force: true })
  }
}, 75_000)

it('skips a fire before the window opens unless a person starts early', async () => {
  const now = new Date()
  const box = await instance(new Date(now.getTime() + 2 * 3_600_000), new Date(now.getTime() + 5 * 3_600_000))
  try {
    const fire = positronic(box)
    expect(await fire.exit, fire.output()).toBe(0)
    expect(fire.output()).toBe('Lane night skipped: its window has not opened; start early with --early.\n')
    expect(await runs(box)).toEqual([])
  } finally { await rm(box.scratch, { recursive: true, force: true }) }
}, 30_000)

it('makes an early start that night\'s run, which the scheduled fire joins', async () => {
  // The window opens at the next minute: the early start comes before it, the fire after it.
  const opens = new Date()
  opens.setSeconds(0, 0)
  // At least 15 s ahead, so the early boot lands before the window opens even on a loaded runner.
  opens.setMinutes(opens.getMinutes() + (opens.getTime() + 60_000 - Date.now() < 15_000 ? 2 : 1))
  const box = await instance(opens, new Date(opens.getTime() + 3 * 3_600_000))
  const early = positronic(box, '--early')
  try {
    expect(await until(() => /Lane night running as \S+-night\./.test(early.output()), 20_000), early.output()).toBe(true)
    expect(Date.now()).toBeLessThan(opens.getTime())
    const [run] = await runs(box)
    await new Promise((done) => setTimeout(done, Math.max(0, opens.getTime() - Date.now() + 1_000)))
    const fire = positronic(box)
    expect(await fire.exit, fire.output()).toBe(0)
    expect(fire.output()).toBe(`Lane night already runs as ${run} under pid ${early.child.pid}; this start joins it.\n`)
    expect(await runs(box)).toEqual([run])
  } finally {
    await stop(early).catch(() => undefined)
    await rm(box.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('exits once its run ends, so the lane is free for the next window', async () => {
  // No refill and an empty queue: the local recap is enough to end the run.
  const now = new Date()
  const box = await instance(new Date(now.getTime() - 5 * 60_000), new Date(now.getTime() + 3 * 3_600_000), false)
  try {
    const fire = positronic(box)
    expect(await Promise.race([fire.exit, new Promise<'hung'>((done) => setTimeout(() => done('hung'), 30_000))]), fire.output()).toBe(5)
    const [run] = await runs(box)
    expect(fire.output()).toBe(`Lane night running as ${run}.\nLane night run ${run} ended (idle).\n`)
    const instanceState = join(box.state, 'positronic', 'nova')
    const log = await readFile(join(instanceState, 'runs', run!, 'log.jsonl'), 'utf8')
    const published = log.indexOf('"kind":"recap.published"')
    expect(published).toBeGreaterThanOrEqual(0)
    expect(log.indexOf('"kind":"run.ended"')).toBeGreaterThan(published)
    for (const extension of ['md', 'html']) {
      expect(await readFile(join(instanceState, 'recaps', `${run}.${extension}`), 'utf8')).toContain('0 finished')
    }
    const again = positronic(box)
    expect(await again.exit, again.output()).toBe(0)
    expect(again.output()).toBe(`Lane night already ran as ${run} in this window; nothing started.\n`)
  } finally { await rm(box.scratch, { recursive: true, force: true }) }
}, 60_000)

it('shows run statuses and rejects malformed starts before opening a config', async () => {
  const box = await instance(new Date(), new Date(Date.now() + 3 * 3_600_000))
  try {
    const invoke = (entry: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
      cwd: repo, env: box.env, encoding: 'utf8', timeout: 20_000,
    })
    const daemon = join(repo, 'apps/daemon/src/bin.ts')
    expect(invoke(daemon, '--lane', 'night').status).toBe(2)
    expect(invoke(cli, 'schedule', 'run', '--folder', box.folder).status).toBe(2)
    expect(invoke(cli, 'wake', '--folder', box.folder).status).toBe(2)
    expect(invoke(daemon, '--config', box.folder, '--lane', 'missing').status).toBe(1)
    expect(invoke(cli, 'schedule', 'run', '--help').stdout.replace(/\s+/g, ' ')).toContain('0 finished, 1 refused, 2 bad arguments, 3 killed, 4 unfinished, 5 idle, 6 fault')
  } finally { await rm(box.scratch, { recursive: true, force: true }) }
}, 60_000)

it('exits zero on a development daemon signal after run.ended', async () => {
  const box = await instance(new Date(), new Date(Date.now() + 3 * 3_600_000), false)
  const child = spawn(process.execPath, ['--import', 'tsx', join(repo, 'apps/daemon/src/bin.ts'),
    '--config', box.folder, '--lane', 'night', '--run', 'late-stop'], { cwd: repo, env: box.env, stdio: 'ignore' })
  const exit = new Promise<number | null>(done => child.once('exit', done))
  try {
    const log = join(box.state, 'positronic', 'nova', 'runs', 'late-stop', 'log.jsonl')
    expect(await until(async () => (await readFile(log, 'utf8').catch(() => '')).includes('"kind":"run.ended"'), 20_000)).toBe(true)
    expect(child.kill('SIGINT')).toBe(true)
    expect(await exit).toBe(0)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await rm(box.scratch, { recursive: true, force: true })
  }
}, 30_000)
