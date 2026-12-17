import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

import { absPath, instant, runId } from '../../../packages/deciding/src/primitives.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { pathWithoutHerdr } from './support/no-herdr.js'

it('restarts from the accepted run log while retaining its lane claim', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-boot-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  await mkdir(home)
  await mkdir(folder)
  let first: Awaited<ReturnType<typeof boot>> | undefined
  let restarted: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    const env = { HOME: home, XDG_STATE_HOME: state, POSITRONIC_SCHEDULE_RELEASE_NOTE: 'Automatic release update failed; using rc.3: doctor refused rc.4' }
    const run = runId('2026-11-02-night')
    const args = ['--config', folder, '--lane', 'night', '--run', run]
    const unsafe = await boot(
      ['--config', folder, '--lane', 'night', '--run', '../../other-instance/runs/target'],
      env,
      { locks: machineLocks({ instance: config.name, root: lockRoot }) },
    ).then(async (session) => {
      await session.close()
      return null
    }, (error: unknown) => error)
    expect(unsafe).toBeInstanceOf(Error)
    expect((unsafe as Error).message).toContain('safe path segment')

    first = await boot(args, env, { locks: machineLocks({ instance: config.name, root: lockRoot }) })
    const claim = (await first.log.events()).find((event) => event.kind === 'run.claimed')
    expect((await first.log.events()).find((event) => event.kind === 'run.started')).toMatchObject({
      releaseNote: 'Automatic release update failed; using rc.3: doctor refused rc.4',
    })
    const accepted = await first.log.append({
      kind: 'run.started',
      at: first.now,
      origin: { kind: 'schedule' },
      causedBy: claim?.id ?? null,
      deadline: null,
    })
    expect(accepted.kind).toBe('run.started')
    expect(first.log.path).toBe(join(state, 'positronic', config.name, 'runs', run, 'log.jsonl'))
    await expect(boot(args, env, {
      locks: machineLocks({ instance: config.name, root: lockRoot }),
    })).rejects.toThrow(`Instance nova already runs ${run} (lane night, pid ${process.pid})`)

    // A new daemon sees the previous process as dead and takes its stale claim.
    restarted = await boot(args, env, {
      locks: machineLocks({
        instance: config.name,
        root: lockRoot,
        probe: { alive: () => false, startedAt: () => null },
      }),
    })

    expect(restarted.run).toBe(run)
    expect(restarted.state.startedAt).toBe(first.now)
    expect((await restarted.log.events()).filter((event) => event.kind === 'run.claimed')).toHaveLength(1)
    expect((await restarted.laneClaim.heartbeat())).toBe(true)
  } finally {
    await restarted?.close()
    await first?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('uses the lane window date for an unnamed run and reports an already live run', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-unnamed-run-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: state }
  const locks = () => machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  let first: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const early = await boot(['--config', folder, '--lane', 'night'], env, {
      locks: locks(), now: () => new Date(2026, 10, 16, 20, 38).getTime(),
    })
    if ('kind' in early) throw new Error('first boot unexpectedly returned already')
    first = early
    expect(first.run).toBe(runId('2026-11-16-night'))

    const atStart = await boot(['--config', folder, '--lane', 'night'], env, {
      locks: locks(), now: () => new Date(2026, 10, 16, 23, 0).getTime(),
    })
    expect(atStart).toEqual({ kind: 'already', reason: 'live', run: '2026-11-16-night', pid: process.pid })
    expect((await first.log.events()).filter((event) => event.kind === 'run.claimed')).toHaveLength(1)
  } finally {
    await first?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('returns cleanly for an ended unnamed run after the lane window has passed', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-ended-unnamed-run-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: state }
  const locks = () => machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const run = '2026-11-17-night'
  const session = await boot(['--config', folder, '--lane', 'night', '--run', run], env, {
    locks: locks(), now: () => new Date(2026, 10, 17, 23, 0).getTime(),
  })
  try {
    await session.log.append({
      kind: 'run.ended', outcome: 'finished', at: session.now, origin: { kind: 'schedule' }, causedBy: null,
    })
  } finally {
    await session.close()
  }
  try {
    const afterEnd = await boot(['--config', folder, '--lane', 'night'], env, {
      locks: locks(), now: () => new Date(2026, 10, 17, 8, 1).getTime(),
    })
    expect(afterEnd).toEqual({ kind: 'already', reason: 'ended', run, pid: null })
    const endedLog = await FileEventLog.open(absPath(join(state, 'positronic', config.name)), runId(run))
    expect((await endedLog.events()).filter((event) => event.kind === 'run.claimed')).toHaveLength(1)
    await endedLog.close()
    const log = await boot(['--config', folder, '--lane', 'night', '--run', run], env, {
      locks: locks(), now: () => new Date(2026, 10, 17, 8, 1).getTime(),
    }).catch((error: unknown) => error)
    expect(log).toBeInstanceOf(Error)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

it('prints the live unnamed run and exits zero through the daemon entry point', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-already-process-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  const laneStart = new Date(Date.now() + 120_000)
  const laneEnd = new Date(laneStart)
  laneEnd.setHours(laneEnd.getHours() + 1)
  const time = (date: Date) => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  config.lanes.push({ name: 'night', at: time(laneStart), until: time(laneEnd), on: true })
  await writeConfig(config)
  const baseArgs = [
    join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder,
    '--lane', 'night',
  ]
  const env = { ...process.env, PATH: await pathWithoutHerdr(scratch), HOME: home, XDG_STATE_HOME: state }
  const first = spawn(process.execPath, baseArgs, { env, stdio: 'ignore' })
  const waitForExit = (child: ReturnType<typeof spawn>) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      first.once('spawn', resolve)
      first.once('error', reject)
    })
    const runLog = join(state, 'positronic', 'nova', 'runs')
    let claimed = false
    for (let attempt = 0; attempt < 100 && !claimed; attempt += 1) {
      for (const run of await readdir(runLog).catch(() => [])) {
        claimed = (await readFile(join(runLog, run, 'log.jsonl'), 'utf8').catch(() => '')).includes('"kind":"run.claimed"')
      }
      if (!claimed) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(claimed).toBe(true)

    const second = spawn(process.execPath, baseArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    second.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    const secondExit = await Promise.race([
      waitForExit(second),
      new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), 10_000)),
    ])
    if (second.exitCode === null) { second.kill('SIGKILL'); await waitForExit(second) }
    expect(secondExit).not.toBe('timed out')
    expect(secondExit).toMatchObject({ code: 0, signal: null })
    const live = JSON.parse(await readFile(join(state, 'positronic', 'nova', 'live-run.json'), 'utf8')) as { run: string; pid: number }
    expect(stdout).toBe(`Lane night already runs as ${live.run} under pid ${live.pid}\n`)
  } finally {
    if (first.exitCode === null) { first.kill('SIGTERM'); await waitForExit(first) }
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)

it('still refuses an explicit different run beside a live unnamed run', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-other-named-run-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: state }
  const locks = () => machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  let first: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const early = await boot(['--config', folder, '--lane', 'night'], env, {
      locks: locks(), now: () => new Date(2026, 10, 16, 20, 38).getTime(),
    })
    if ('kind' in early) throw new Error('first boot unexpectedly returned already')
    first = early
    await expect(boot(['--config', folder, '--lane', 'night', '--run', 'other'], env, {
      locks: locks(), now: () => new Date(2026, 10, 16, 23, 0).getTime(),
    })).rejects.toThrow(/Instance nova already runs 2026-11-16-night/)
  } finally {
    await first?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('keeps the daemon executable alive until shutdown is signaled', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-process-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const child = spawn(process.execPath, [
    join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder,
    '--lane', 'night',
    '--run', '2026-11-02-night',
  ], { env: { ...process.env, PATH: await pathWithoutHerdr(scratch), HOME: home, XDG_STATE_HOME: join(scratch, 'state') }, stdio: 'ignore' })
  const waitForExit = (timeoutMs: number) => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Daemon process did not exit within ${timeoutMs}ms`)), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(child.exitCode).toBeNull()
    const exit = waitForExit(120_000)
    child.kill('SIGTERM')
    await exit
  } finally {
    if (child.exitCode === null && child.pid !== undefined) {
      child.kill('SIGKILL')
      await waitForExit(120_000)
    }
    await rm(scratch, { recursive: true, force: true })
  }
}, 250_000)

it('refuses to boot a refill lane without an until cutoff through the daemon entry point', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-refill-cutoff-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', on: true, refill: true } as never)
  await writeConfig(config)
  const child = spawn(process.execPath, [
    join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder,
    '--lane', 'night',
    '--run', 'manual-night-run',
  ], { env: { ...process.env, PATH: await pathWithoutHerdr(scratch), HOME: home, XDG_STATE_HOME: join(scratch, 'state') }, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    const result = await exit
    expect(result.code).toBe(1)
    expect(stderr).toContain('a refilling lane requires an until cutoff')
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await exit
    }
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)

/** An instance with two lanes, for F34: one live run at a time. */
async function twoLaneInstance(prefix: string) {
  const scratch = await mkdtemp(join(tmpdir(), prefix))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.lanes.push({ name: 'noon', at: '11:00', until: '14:00', on: true })
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: state }
  const locks = () => machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const refusals = async () => ((await readFile(join(state, 'positronic', 'nova', 'refused.jsonl'), 'utf8').catch(() => '')))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
  return { scratch, home, folder, state, env, locks, refusals }
}

it('refuses a second live run of one instance, naming the live run, and logs the refusal (F34)', async () => {
  const { scratch, folder, env, locks, refusals } = await twoLaneInstance('positronic-daemon-one-run-')
  const sessions: Awaited<ReturnType<typeof boot>>[] = []
  try {
    const live = await boot(['--config', folder, '--lane', 'night', '--run', 'night-run'], env, { locks: locks() })
    sessions.push(live)

    await expect(boot(['--config', folder, '--lane', 'noon', '--run', 'noon-run'], env, { locks: locks() }))
      .rejects.toThrow(/Instance nova already runs night-run \(lane night, pid \d+\); one run at a time/)
    expect(await refusals()).toEqual([expect.objectContaining({
      refused: 'noon-run', lane: 'noon', why: 'instance-busy', liveRun: 'night-run', liveLane: 'night', livePid: process.pid,
    })])

    // Once the live run lets go, the next one starts.
    await live.close()
    sessions.splice(0)
    const next = await boot(['--config', folder, '--lane', 'noon', '--run', 'noon-run'], env, { locks: locks() })
    sessions.push(next)
    expect((await next.log.events()).some((event) => event.kind === 'run.claimed')).toBe(true)
    expect(await refusals()).toHaveLength(1)
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('lets the weekly controller\'s own sessions run side by side, so earlier windows still drain (F34 exemption)', async () => {
  const { scratch, folder, env, locks, refusals } = await twoLaneInstance('positronic-daemon-weekly-exempt-')
  const sessions: Awaited<ReturnType<typeof boot>>[] = []
  const scheduled = (key: string) => ({
    title: key, deadline: instant(Date.now() + 3_600_000), concurrency: 2, claimLane: `night/${key}`, poolCaps: {},
  })
  try {
    for (const key of ['w1', 'w2']) {
      sessions.push(await boot(['--config', folder, '--lane', 'night', '--run', `weekly-night-${key}`], env, {
        locks: locks(), scheduled: scheduled(key), instanceClaim: 'shared',
      }))
    }
    expect(sessions).toHaveLength(2)
    expect(await refusals()).toEqual([])
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses a second daemon process on another lane through the entry point, and exits non-zero (F34)', async () => {
  const { scratch, home, folder, state, refusals } = await twoLaneInstance('positronic-daemon-one-process-')
  const path = await pathWithoutHerdr(scratch)
  const start = (lane: string, run: string) => spawn(process.execPath, [
    join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder, '--lane', lane, '--run', run,
  ], { env: { ...process.env, PATH: path, HOME: home, XDG_STATE_HOME: state }, stdio: ['ignore', 'ignore', 'pipe'] })
  const exited = (child: ReturnType<typeof spawn>) => new Promise<number | null>((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode)
    else child.once('exit', (code) => resolve(code))
  })
  const first = start('night', 'night-run')
  try {
    // Wait until the first daemon holds its claims.
    const runLog = join(state, 'positronic', 'nova', 'runs', 'night-run', 'log.jsonl')
    for (let i = 0; i < 600 && !(await readFile(runLog, 'utf8').catch(() => '')).includes('run.claimed'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const second = start('noon', 'noon-run')
    let stderr = ''
    second.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    const code = await Promise.race([exited(second), new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 30_000))])
    if (second.exitCode === null) { second.kill('SIGKILL'); await exited(second) }
    expect(code).not.toBe('still running')
    expect(code).not.toBe(0)
    expect(stderr).toContain('Instance nova already runs night-run (lane night')
    expect(await refusals()).toEqual([expect.objectContaining({ refused: 'noon-run', liveRun: 'night-run' })])
    expect(first.exitCode).toBeNull()
  } finally {
    if (first.exitCode === null) { first.kill('SIGTERM'); await exited(first) }
    await rm(scratch, { recursive: true, force: true })
  }
}, 120_000)

it('takes --until as the run\'s deadline in place of its lane\'s, and refuses a malformed one', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-until-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  await mkdir(home)
  await mkdir(folder)
  const at = (day: number, hours: number, minutes: number) => new Date(2026, 10, day, hours, minutes).getTime()
  const now = at(16, 18, 40)
  const sessions: Awaited<ReturnType<typeof boot>>[] = []
  try {
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    config.lanes.push({ name: 'day', at: '09:00', until: '17:00', on: true, refill: true })
    await writeConfig(config)
    const env = { HOME: home, XDG_STATE_HOME: state }
    const open = async (lane: string, run: string, ...extra: string[]) => {
      const session = await boot(['--config', folder, '--lane', lane, '--run', run, ...extra], env, {
        locks: machineLocks({ instance: config.name, root: lockRoot }), now: () => now,
      })
      sessions.push(session)
      return session
    }
    const startedDeadline = async (session: Awaited<ReturnType<typeof boot>>) =>
      (await session.log.events()).find((event) => event.kind === 'run.started')

    const tonight = await open('night', 'until-tonight', '--until', '21:30')
    expect(await startedDeadline(tonight)).toMatchObject({ deadline: at(16, 21, 30) })
    expect(tonight.state.deadline).toBe(at(16, 21, 30))
    await tonight.close()
    sessions.pop()

    // A time already past today names tomorrow, as a lane's own window does.
    const tomorrow = await open('day', 'until-tomorrow', '--until', '06:15')
    expect(await startedDeadline(tomorrow)).toMatchObject({ deadline: at(17, 6, 15) })

    for (const bad of ['25:00', '7:30', '07:60', 'soon']) {
      await expect(boot(['--config', folder, '--lane', 'night', '--run', `bad-${bad.replace(':', '')}`, '--until', bad], env, {
        locks: machineLocks({ instance: config.name, root: lockRoot }), now: () => now,
      })).rejects.toThrow(`Invalid --until ${bad}`)
    }
    await expect(boot(['--config', folder, '--lane', 'night', '--run', 'bare-until', '--until'], env, {
      locks: machineLocks({ instance: config.name, root: lockRoot }), now: () => now,
    })).rejects.toThrow('Missing --until')
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('keeps the lane\'s deadline when no --until is given', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-until-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const now = new Date(2026, 10, 16, 10, 0).getTime()
  let session: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'day', at: '09:00', until: '17:00', on: true, refill: true })
    await writeConfig(config)
    session = await boot(['--config', folder, '--lane', 'day', '--run', 'lane-deadline'], { HOME: home, XDG_STATE_HOME: state }, {
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }), now: () => now,
    })
    expect((await session.log.events()).find((event) => event.kind === 'run.started'))
      .toMatchObject({ deadline: new Date(2026, 10, 16, 17, 0).getTime() })
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('derives the lane window run id while keeping --until as the deadline', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-unnamed-until-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const now = new Date(2026, 10, 16, 20, 38).getTime()
  const cutoff = new Date(2026, 10, 17, 6, 15).getTime()
  let session: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    const booted = await boot(['--config', folder, '--lane', 'night', '--until', '06:15'], { HOME: home, XDG_STATE_HOME: state }, {
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }), now: () => now,
    })
    if ('kind' in booted) throw new Error('unnamed --until boot unexpectedly returned already')
    session = booted
    expect(session.run).toBe(runId('2026-11-16-night'))
    expect(session.state.deadline).toBe(cutoff)
    expect((await session.log.events()).find((event) => event.kind === 'run.started'))
      .toMatchObject({ deadline: cutoff })
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it.each([
  { label: 'after a daylight-saving gap', day: 8, hour: 14, minute: 0 },
  { label: 'exactly at the requested time', day: 9, hour: 2, minute: 30 },
])('keeps the requested cutoff $label', async ({ day, hour, minute }) => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-until-dst-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const priorZone = process.env['TZ']
  let session: Awaited<ReturnType<typeof boot>> | undefined
  try {
    process.env['TZ'] = 'America/New_York'
    await Promise.all([mkdir(home), mkdir(folder)])
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    session = await boot(['--config', folder, '--lane', 'night', '--run', 'dst-cutoff', '--until', '02:30'],
      { HOME: home, XDG_STATE_HOME: state }, {
        locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
        now: () => new Date(2026, 2, day, hour, minute).getTime(),
      })
    const started = (await session.log.events()).find((event) => event.kind === 'run.started')
    expect(started).toMatchObject({ deadline: new Date(2026, 2, 9, 2, 30).getTime() })
  } finally {
    if (priorZone === undefined) delete process.env['TZ']
    else process.env['TZ'] = priorZone
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
it('holds one claim per lane, so a second run id on that lane cannot boot or open a log', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-lane-claim-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  await mkdir(home)
  await mkdir(folder)
  let first: Awaited<ReturnType<typeof boot>> | undefined
  let second: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    const env = { HOME: home, XDG_STATE_HOME: state }
    const locks = () => machineLocks({ instance: config.name, root: lockRoot })
    const bootRun = (run: string) => boot(['--config', folder, '--lane', 'night', '--run', run], env, { locks: locks() })
    const secondLog = join(state, 'positronic', config.name, 'runs', 'night-b', 'log.jsonl')

    first = await bootRun('night-a')
    await expect(bootRun('night-b')).rejects.toThrow(/already runs night-a|Lane night is held/)
    await expect(access(secondLog)).rejects.toMatchObject({ code: 'ENOENT' })

    await first.close()
    first = undefined
    second = await bootRun('night-b')
    expect(second.run).toBe('night-b')
    expect(second.log.path).toBe(secondLog)
  } finally {
    await second?.close()
    await first?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('gives a plain lane its own concurrency and per-pool caps, and one seat when it names none', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-lane-seats-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const now = new Date(2026, 10, 16, 21, 0).getTime()
  const sessions: Awaited<ReturnType<typeof boot>>[] = []
  try {
    const answers = ['nova', folder, 'claude', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.pools = { claude: { concurrency: 8 }, codex: { concurrency: 4 }, agy: { concurrency: 2 } }
    config.lanes.push(
      { name: 'night', at: '20:30', until: '23:30', on: true, refill: true, concurrency: 8, poolCaps: { claude: 8, codex: 2, agy: 3 } },
      { name: 'plain', at: '06:00', until: '07:00', on: true },
    )
    await writeConfig(config)
    const locks = machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
    const night = await boot(['--config', folder, '--lane', 'night', '--run', 'night-seats'], { HOME: home, XDG_STATE_HOME: state }, { locks, now: () => now })
    sessions.push(night)
    expect(night.state.concurrency).toBe(8)
    // A lane cap above the pool's own concurrency (agy 3 against 2) does not raise it.
    expect(night.state.pools).toMatchObject({ claude: { concurrency: 8 }, codex: { concurrency: 2 }, agy: { concurrency: 2 } })
    await night.close()
    sessions.pop()

    const plain = await boot(['--config', folder, '--lane', 'plain', '--run', 'plain-seats'], { HOME: home, XDG_STATE_HOME: state }, { locks, now: () => now })
    sessions.push(plain)
    expect(plain.state.concurrency).toBe(1)
    expect(plain.state.pools).toMatchObject({ claude: { concurrency: 8 }, codex: { concurrency: 4 }, agy: { concurrency: 2 } })
  } finally {
    for (const session of sessions) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
