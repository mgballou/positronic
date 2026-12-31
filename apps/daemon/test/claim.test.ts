import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'

import { expect, it } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { claimInstance, claimRun } from '../src/claim.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'

/** The pid of a process that has already exited. */
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (child.pid === undefined) throw new Error('no child spawned')
  return child.pid
}

/** Rewrite a held claim so its holder is a process that is gone, as after a crash. */
const kill = async (path: string, pid: number): Promise<void> => {
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  await writeFile(path, JSON.stringify({ ...record, pid }))
}

it('lets one of two successors racing for a dead lane and run claim take them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-daemon-claim-'))
  const released: Array<() => Promise<void>> = []
  try {
    const dead = await claimRun(machineLocks({ root, instance: 'nova' }), 'nova', 'night', 'r1')
    const pid = deadPid()
    await kill(dead.lane.path, pid)
    await kill(dead.run.path, pid)

    const results = await Promise.allSettled([0, 1].map(() =>
      claimRun(machineLocks({ root, instance: 'nova' }), 'nova', 'night', 'r1')))

    const won = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    const lost = results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : [])
    for (const claims of won) released.push(() => claims.release())
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(1)
    expect(lost[0]).toBeInstanceOf(Error)
    expect((lost[0] as Error).message).toMatch(/is held by/)
    const winner = won[0]!
    expect((JSON.parse(await readFile(winner.lane.path, 'utf8')) as { token: string }).token).toBe(winner.lane.token)
    expect((JSON.parse(await readFile(winner.run.path, 'utf8')) as { token: string }).token).toBe(winner.run.token)
  } finally {
    for (const release of released) await release()
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * a run id is not the grain of a claim, a lane is. Two run ids over one lane read one
 * `queue/<lane>/` folder, so without the lane claim both would start the same row. The sessions here
 * are `shared`, as the weekly controller boots them, so they take no instance claim (F34) and the lane
 * claim is the only thing between them.
 */
it('lets exactly one of two run ids over one lane boot and start its row', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-two-runs-one-lane-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const work = join(scratch, 'work')
  await Promise.all([mkdir(home), mkdir(join(folder, 'queue', 'night'), { recursive: true }), mkdir(work)])
  const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
  await writeConfig(withoutStopTimes(await questions(async () => answers.shift()!, home)))
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify([{
    name: 'lane-row', brief: 'Do the lane row.', cwd: work, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
  }]))

  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      return { runner: `fake:${request.name ?? ''}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const env = { HOME: home, XDG_STATE_HOME: state }
  const bootRun = (run: string) => boot(['--config', folder, '--lane', 'night', '--run', run], env, {
    locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
    instanceClaim: 'shared',
    taskAdapters: { claude: adapter },
    sendPrompt: async () => undefined,
    hasTaskPane: async () => false,
    observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
    probeHarness: async () => { throw new Error('no Herdr in this test') },
  })
  /** One daemon tick as `bin.ts` polls it. */
  const tick = async (session: DaemonSession): Promise<void> => {
    await session.readInputs()
    await session.observeTasks()
    await session.dispatch(await session.nextDecision())
  }
  const logOf = (run: string) => join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl')

  const open: DaemonSession[] = []
  try {
    const settled = await Promise.allSettled([bootRun('night-a'), bootRun('night-b')])
    const booted = settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    const refused = settled.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : [])
    open.push(...booted)
    for (const session of booted) await tick(session)

    // The row starts once, from one run, and the other run id never opened a log.
    expect(starts).toEqual(['lane-row'])
    expect(booted).toHaveLength(1)
    expect(refused).toHaveLength(1)
    expect((refused[0] as Error).message).toMatch(/^Lane night is held by nova \(pid \d+\)$/)
    const winner = booted[0]!
    const loser = String(winner.run) === 'night-a' ? 'night-b' : 'night-a'
    await expect(access(logOf(loser))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await winner.log.events()).filter((event) => event.kind === 'task.started')).toHaveLength(1)

    // Once the run on the lane lets go, the other run id boots.
    await winner.close()
    open.splice(0)
    const next = await bootRun(loser)
    open.push(next)
    expect(String(next.run)).toBe(loser)
  } finally {
    for (const session of open) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('retains concurrent refusals from separate processes across both logging paths', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-refusals-'))
  const folder = join(scratch, 'instance'), alias = join(scratch, 'alias'), root = join(scratch, 'locks')
  const instance = 'nova'
  const now = () => 0
  const locks = machineLocks({ instance, root })
  const path = join(folder, 'refused.jsonl')
  const children: { child: ReturnType<typeof spawn>; exited: Promise<unknown> }[] = []
  try {
    await mkdir(folder)
    await symlink(folder, alias, 'junction')
    const holder = await claimInstance(locks, instance, 'daily', 'daily-run', { folder, now }, { named: false })
    if ('kind' in holder) throw new Error('Expected to claim the instance')
    try {
      const old = Array.from({ length: 500 }, (_, i) => ({ refused: `old-${i}` }))
      await writeFile(path, old.map(entry => JSON.stringify(entry)).join('\n') + '\n')
      const kinds = ['weekly', 'direct', 'direct', 'after-stop', 'after-stop', 'after-stop'] as const
      const writers = kinds.map((kind, index) => {
        const run = `attempt-${index}`
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
          import { machineLocks } from './packages/locks/src/index.ts'
          import { claimInstance, InstanceBusy } from './apps/daemon/src/claim.ts'
          import { makeWay } from './apps/daemon/src/admission.ts'
          const [instance, root, folder, kind, run] = process.argv.slice(1)
          const locks = machineLocks({ instance, root })
          const records = { folder, now: () => 0 }
          const claim = refusal => claimInstance(locks, instance, 'noon', run, records, {
            refusal, weeklyController: kind === 'weekly',
          })
          const start = new Promise(resolve => process.once('message', resolve))
          process.send('ready')
          await start
          process.disconnect()
          try {
            if (kind === 'after-stop') {
              await makeWay({
                claim, locks, lane: 'noon', run, named: false, deadline: 0, records,
                now: records.now, sleep: async () => {}, sendStop: async () => 'scratch-stop',
              })
            } else {
              await claim('log')
            }
            throw new Error('Expected a refusal')
          } catch (error) {
            if (!(error instanceof InstanceBusy) || error.live?.run !== 'daily-run') throw error
          }
        `, instance, root, index % 2 === 0 ? folder : alias, kind, run], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
        const exited = once(child, 'exit')
        children.push({ child, exited })
        const ready = Promise.race([once(child, 'message'), exited]).then(([message]) => message)
        return { run, kind, child, ready, exited }
      })
      expect(await Promise.all(writers.map(writer => writer.ready))).toEqual(kinds.map(() => 'ready'))
      for (const writer of writers) writer.child.send('start')
      expect(await Promise.all(writers.map(writer => writer.exited))).toEqual(kinds.map(() => [0, null]))
      const entries = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as { refused: string })
      expect(entries).toHaveLength(500)
      expect(entries.filter(entry => entry.refused.startsWith('attempt-'))).toHaveLength(writers.length)
      expect(entries.slice(0, -writers.length)).toEqual(old.slice(writers.length))
      expect(entries.slice(-writers.length)).toEqual(expect.arrayContaining(writers.map(({ run, kind }) => expect.objectContaining({
        refused: run, liveRun: 'daily-run', why: kind === 'after-stop' ? 'instance-busy-after-stop' : 'instance-busy',
        ...(kind === 'after-stop' ? { stop: 'scratch-stop' } : {}),
      }))))
    } finally {
      await holder.release()
    }
  } finally {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill()
    await Promise.allSettled(children.map(({ exited }) => exited))
    await rm(scratch, { recursive: true, force: true })
  }
}, 20_000)

it('refuses a second boot after the wall clock moves while the first daemon remains live', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-clock-step-'))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  const root = join(state, 'positronic', 'machine', 'locks')
  const started = Date.now() - process.uptime() * 1000
  let shift = 0
  const probe = {
    alive: () => true,
    startedAt: () => started + shift,
    identity: () => ({ boot: '00000000-0000-4000-8000-000000000001', pidNamespace: 'pid:[1]', ticks: '42' }),
  }
  const sessions: DaemonSession[] = []
  try {
    await Promise.all([mkdir(home), mkdir(folder)])
    const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
    await writeConfig(withoutStopTimes(await questions(async () => answers.shift()!, home)))
    const start = async (run: string) => {
      const session = await boot(['--config', folder, '--lane', 'night', '--run', run],
        { HOME: home, XDG_STATE_HOME: state }, {
          locks: machineLocks({ instance: 'nova', root, probe }),
          now: () => Date.now() + shift,
          sendPrompt: async () => undefined,
        })
      sessions.push(session)
      return session
    }
    const first = await start('first')
    shift = 60 * 60 * 1000
    await expect(start('second')).rejects.toThrow(/already runs first/)
    expect(await first.laneClaim.heartbeat()).toBe(true)
    await expect(access(join(state, 'positronic', 'nova', 'runs', 'second', 'log.jsonl')))
      .rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    for (const session of sessions.reverse()) await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('sweeps an old dead writer draft at daemon boot', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-boot-drafts-'))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  const waiting = join(state, 'positronic', 'nova', 'chat-reports', 'waiting')
  try {
    await Promise.all([mkdir(home), mkdir(folder), mkdir(waiting, { recursive: true })])
    const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
    await writeConfig(withoutStopTimes(await questions(async () => answers.shift()!, home)))
    const draft = join(waiting, `.report.json.${deadPid()}-abcdef123456.tmp`)
    await writeFile(draft, '{')
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(draft, old, old)
    const session = await boot(['--config', folder, '--lane', 'night', '--run', 'drafts'],
      { HOME: home, XDG_STATE_HOME: state }, { sendPrompt: async () => undefined })
    try {
      expect(await readdir(waiting)).toEqual([])
    } finally { await session.close() }
  } finally { await rm(scratch, { recursive: true, force: true }) }
})
