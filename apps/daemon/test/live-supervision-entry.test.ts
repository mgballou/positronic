import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { pathWithoutHerdr } from './support/no-herdr.js'

it('runs the real daemon entry point on control files and wall-clock polls', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-live-supervision-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const run = 'live-supervision-run'
  const control = join(state, 'positronic', 'nova', 'control')
  const log = join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl')
  await mkdir(home)
  await mkdir(folder)
  await mkdir(control, { recursive: true })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await writeFile(join(control, '001-stop.json'), JSON.stringify({
    kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
  }))
  await writeFile(join(control, '002-queue-edit.json'), JSON.stringify({
    kind: 'add',
    runId: run,
    task: {
      id: 'held-task', budget: 1, minutes: 5, lock: null, cwd: folder,
      brief: 'This real queue row must stay stopped and never start a paid turn.',
    },
    origin: { kind: 'human', via: 'cli' },
  }))

  // Node runs the daemon itself, so SIGTERM reaches its handler: tsx's CLI wrapper SIGKILLs a child that
  // does not report the signal within 30 ms and exits 143.
  const child = spawn(process.execPath, [
    '--import', 'tsx',
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder, '--lane', 'night', '--run', run,
  ], { env: { ...process.env, PATH: await pathWithoutHerdr(scratch), HOME: home, XDG_STATE_HOME: state }, stdio: 'ignore' })
  const waitForExit = (timeoutMs: number) => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Daemon did not exit within ${timeoutMs}ms`)), timeoutMs)
    child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    let events: Array<{ kind: string }> = []
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const text = await readFile(log, 'utf8').catch(() => '')
      events = text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string })
      if (events.some((event) => event.kind === 'run.stopped') && events.some((event) => event.kind === 'queue.edited')) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(events.map((event) => event.kind)).toContain('run.stopped')
    expect(events.map((event) => event.kind)).toContain('queue.edited')
    expect(events.map((event) => event.kind)).not.toContain('task.started')
    const exit = waitForExit(5_000)
    child.kill('SIGTERM')
    await exit
    expect(child.exitCode).toBe(0)
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(5_000)
    }
    await rm(scratch, { recursive: true, force: true })
  }
}, 20_000)
