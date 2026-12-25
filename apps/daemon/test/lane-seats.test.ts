import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { clockFace, instant, taskId } from '../../../packages/deciding/src/primitives.js'
import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { poolCapCommand } from '../../cli/src/pool-cap.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'

/**
 * A lane's own seats reach admission. An adopted night lane carries `concurrency: 8` and a Claude
 * cap of 8; without them the daemon would admit at most the scheduler's default 5 tasks, and only 2
 * Claude tasks, its default Claude cap.
 */
async function withLane({ cap, refill, meterCaps }: { cap?: number, refill?: boolean, meterCaps?: 'scheduled' | 'lane' }, check: (fixture: {
  daemon: DaemonSession
  tick: () => Promise<void>
  starts: string[]
  folder: string
  home: string
  state: string
}) => Promise<void>) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-lane-seat-admission-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const work = join(scratch, 'work')
  await Promise.all([mkdir(home), mkdir(join(folder, 'queue', 'night'), { recursive: true }), mkdir(work)])
  const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = withoutStopTimes(await questions(async () => answers.shift()!, home))
  if (cap !== undefined) config.pools = { claude: { concurrency: 8 } }
  const night = config.lanes.find((lane) => lane.name === 'night')!
  night.concurrency = 8
  if (cap !== undefined) night.poolCaps = { claude: cap }
  const args = ['--config', folder, '--lane', 'night', '--run', 'night-seats']
  if (refill) {
    config.pools = { ...config.pools, codex: { concurrency: 2 } }
    const cutoff = new Date(Date.now() + 3 * 60 * 60_000)
    night.until = clockFace([cutoff.getHours(), cutoff.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':'))
    night.refill = true
    args.push('--until', night.until)
  }
  if (meterCaps !== undefined) {
    config.pools = { claude: { concurrency: 2 }, 'api-credit': { concurrency: 0, budget: { shape: 'metered', reader: { command: ['read-credit'] } } } }
    if (meterCaps === 'lane') night.poolCaps = { 'api-credit': 3 }
  }
  await writeConfig(config)
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify(Array.from({ length: 10 }, (_, index) => ({
    name: `row-${index}`, brief: 'Do the row.', cwd: work, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
    ...(meterCaps !== undefined && index === 0 ? { agent: { kind: 'claude', pool: 'api-credit' } } : {}),
  }))))

  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request.name ?? '')
      return { runner: `fake:${request.name ?? ''}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  let session: DaemonSession | undefined
  try {
    session = await boot(args, { HOME: home, XDG_STATE_HOME: state, CODEX_HOME: join(home, '.codex') }, {
      locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
      taskAdapters: { claude: adapter },
      sendPrompt: async () => undefined,
      hasTaskPane: async () => true,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      probeHarness: async () => { throw new Error('no Herdr in this test') },
      measureDisk: async () => 1n << 50n,
      // A meter has no window to read; let the pool's slots alone decide.
      ...(meterCaps === undefined ? {} : { readPoolBudget: async () => ({ kind: 'not-required' as const }) }),
      ...(meterCaps !== 'scheduled' ? {} : { scheduled: {
        title: 'one-shot', deadline: instant(Date.now() + 3 * 60 * 60_000), concurrency: 5, claimLane: 'night', poolCaps: { claude: 2, 'api-credit': 3 },
      } }),
    })
    const daemon = session
    const tick = async () => {
      await daemon.readInputs()
      await daemon.observeTasks()
      await daemon.dispatch(await daemon.nextDecision())
    }
    await check({ daemon, tick, starts, folder, home, state })
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
}

it('starts as many Claude rows as a plain lane carries seats for, not the default caps', async () => {
  await withLane({ cap: 8 }, async ({ tick, starts }) => {
    for (let i = 0; i < 12; i += 1) await tick()
    expect(starts).toHaveLength(8)
  })
}, 60_000)

it('lowers, holds and reopens a live pool while running rows finish', async () => {
  await withLane({ cap: 2 }, async ({ daemon, tick, starts, folder, home, state }) => {
    const cap = async (value: number) => {
      const result = await poolCapCommand(['--folder', folder, '--lane', 'night', '--pool', 'claude',
        '--cap', String(value), '--run', 'night-seats'], { HOME: home, XDG_STATE_HOME: state })
      expect(result.code, result.stderr).toBe(0)
    }
    const finish = async (task: string) => {
      const directory = join(state, 'positronic', 'nova', 'sentinels')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, task + '.json'), JSON.stringify({
        task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done',
        outcome: 'Finished.', next: null, produced: [],
        checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read it.' }],
      }))
    }
    await tick()
    await tick()
    expect(starts).toHaveLength(2)
    await cap(1)
    await finish(starts[0]!)
    await tick()
    expect(daemon.state.running).toHaveLength(1)
    expect(starts).toHaveLength(2)
    await cap(0)
    await finish(starts[1]!)
    await tick()
    expect(daemon.state.running).toHaveLength(0)
    expect(starts).toHaveLength(2)
    await cap(4)
    await tick()
    expect(starts.length).toBeGreaterThan(2)
  })
}, 60_000)

it('the core sees a built-in pool held after boot without a pool table', async () => {
  await withLane({}, async ({ daemon, tick, starts, folder, home, state }) => {
    const set = async (limit: number) => {
      const result = await poolCapCommand(['--folder', folder, '--pool', 'claude', '--concurrency', String(limit)],
        { HOME: home, XDG_STATE_HOME: state })
      expect(result.code, result.stderr).toBe(0)
    }
    await set(0)
    await tick()
    expect(starts).toEqual([])
    expect(await daemon.log.events()).toContainEqual(expect.objectContaining({ kind: 'runner.waited', pool: 'claude' }))
    await set(1)
    await tick()
    expect(starts).toHaveLength(1)
  })
}, 60_000)

it.each(['scheduled', 'lane'] as const)('a %s cap gives a dollar meter no slot', async (meterCaps) => {
  await withLane({ meterCaps }, async ({ daemon, tick, starts }) => {
    await daemon.readInputs()
    const proposed = await daemon.admit({
      phase: 'dispatching', events: [], commands: [{ kind: 'start-task', task: taskId('row-0'), pool: 'api-credit' }],
    }, { claude: 2, 'api-credit': 3 })
    expect(proposed.commands).toEqual([])
    for (let i = 0; i < 4; i += 1) await tick()
    expect(starts).toHaveLength(2)
    expect(starts.join()).not.toContain('row-0')
    expect(await daemon.log.events()).toContainEqual(expect.objectContaining({ task: 'row-0', why: 'pool-benched' }))
  })
}, 60_000)

it('asks for idle pool work only after a held pool reopens', async () => {
  await withLane({ cap: 1, refill: true }, async ({ daemon, tick, starts, folder, home, state }) => {
    const cli = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))
    const setCodexCap = (concurrency: number) => promisify(execFile)(process.execPath, [
      '--import', 'tsx', cli, 'pool-cap', '--folder', folder, '--pool', 'codex',
      '--concurrency', String(concurrency), '--run', 'night-seats',
    ], {
      env: { ...process.env, HOME: home, XDG_STATE_HOME: state, CODEX_HOME: join(home, '.codex') },
      timeout: 15_000,
    })
    const codexRefills = async () => (await daemon.log.events()).filter((event) =>
      event.kind === 'prompt.sent' && event.prompt === 'queue-empty' && event.slots.idlePool === 'codex')

    await setCodexCap(0)
    await tick()
    expect(starts).toHaveLength(1)
    expect(await codexRefills()).toHaveLength(0)

    await setCodexCap(2)
    await tick()
    expect(starts).toHaveLength(1)
    expect(await codexRefills()).toHaveLength(1)
  })
}, 60_000)
