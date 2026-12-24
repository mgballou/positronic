import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { expect, it } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { claimRun } from '../src/claim.js'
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
