import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import type { AdapterStartRequest, IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import type { HostPlacement } from '../src/admission.js'
import { boot } from '../src/main.js'
import type { BootDependencies, DaemonSession } from '../src/main.js'

type Trial = {
  readonly placement: BootDependencies['hostPlacementForTask']
  readonly now?: () => number
  /** Queue rows, by name, on a lane with one seat. Default: one row, `row-0`. */
  readonly rows?: readonly string[]
  /** Answers the claude pool's budget read, which the daemon awaits before it admits a row. */
  readonly readPoolBudget?: NonNullable<BootDependencies['readPoolBudget']>
}

/** Boot a daemon in a scratch home with one queued row and a fake adapter; poll as `bin.ts` does. */
async function runDaemon(trial: Trial, ticks = 3): Promise<{ starts: AdapterStartRequest[]; selected: string[]; proposedStarts: number[] }> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-remote-host-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const work = join(scratch, 'work')
  await Promise.all([mkdir(home), mkdir(join(folder, 'queue', 'night'), { recursive: true }), mkdir(work)])
  const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = withoutStopTimes(await questions(async () => answers.shift()!, home))
  if (trial.readPoolBudget !== undefined) {
    config.pools = {
      ...config.pools,
      claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95, reader: { command: ['budget-reader'] } } },
    }
  }
  const lanes = trial.rows === undefined ? config.lanes : config.lanes.map((lane) => ({ ...lane, concurrency: 1 }))
  await writeConfig({ ...config, lanes })
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify((trial.rows ?? ['row-0']).map((name) => ({
    name, brief: 'Do the row.', cwd: work, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
  }))))
  const starts: AdapterStartRequest[] = []
  const selected: string[] = []
  const proposedStarts: number[] = []
  const adapter: IntegrationAdapter = {
    async start(request) {
      starts.push(request)
      return { runner: `fake:${request.name ?? ''}` }
    },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  let session: DaemonSession | undefined
  try {
    session = await boot(['--config', folder, '--lane', 'night', '--run', 'remote-host'], { HOME: home, XDG_STATE_HOME: state }, {
      locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
      taskAdapters: { claude: adapter },
      sendPrompt: async () => undefined,
      hasTaskPane: async () => true,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      probeHarness: async () => { throw new Error('no Herdr in this test') },
      measureDisk: async () => 1n << 50n,
      ...(trial.readPoolBudget === undefined ? {} : { readPoolBudget: trial.readPoolBudget }),
      ...(trial.now === undefined ? {} : { now: trial.now }),
      ...(trial.placement === undefined ? {} : { hostPlacementForTask: trial.placement }),
      onHostSelected: async (_task, host) => { selected.push(host) },
    })
    for (let tick = 0; tick < ticks; tick += 1) {
      await session.readInputs()
      await session.observeTasks()
      const decision = await session.nextDecision()
      proposedStarts.push(decision.commands.filter((command) => command.kind === 'start-task').length)
      await session.dispatch(decision)
    }
    return { starts, selected, proposedStarts }
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
}

const host = (name: string, freeGB: number, reserveGB: number, readAt: number) => ({
  host: name, ownerReserveGB: reserveGB, reading: { kind: 'reading' as const, freeGB, readAt: instant(readAt) },
})

it('hands the pinned host to the adapter in the start request, not only to the selection callback', async () => {
  const at = Date.now()
  const placement: HostPlacement = {
    hosts: [host('build-mac', 12, 8, at), host('linux-box', 40, 10, at)],
    pinnedHost: 'build-mac',
  }
  const { starts, selected } = await runDaemon({ placement: () => placement, now: () => at })
  expect(selected).toEqual(['build-mac'])
  expect(starts.map((request) => request.host)).toEqual(['build-mac'])
}, 60_000)

it('judges host freshness against the clock at admission, after the awaited gates', async () => {
  let current = Date.now()
  const sampledAt = current
  const placement: HostPlacement = { hosts: [host('build-mac', 20, 8, sampledAt)], maxReadingAgeMs: 100 }
  const { starts, selected, proposedStarts } = await runDaemon({
    placement: () => placement,
    now: () => current,
    // The budget read takes 200 ms of the daemon's clock, past the 100 ms freshness limit.
    readPoolBudget: async () => { current += 200; return { kind: 'reading', percent: 10, readAt: instant(current) } },
  }, 1)
  expect(proposedStarts).toEqual([0])
  expect(starts).toEqual([])
  expect(selected).toEqual([])
}, 60_000)

it('admits on the same host when the budget read leaves the clock where it was', async () => {
  const at = Date.now()
  const placement: HostPlacement = { hosts: [host('build-mac', 20, 8, at)], maxReadingAgeMs: 100 }
  const { starts, selected } = await runDaemon({
    placement: () => placement,
    now: () => at,
    readPoolBudget: async () => ({ kind: 'reading', percent: 10, readAt: instant(at) }),
  })
  expect(selected).toEqual(['build-mac'])
  expect(starts.map((request) => request.host)).toEqual(['build-mac'])
}, 60_000)

it('takes dispatch hosts only from the current pass when re-admission selects none', async () => {
  const at = Date.now()
  let passes = 0
  const { starts, selected } = await runDaemon({
    placement: () => (passes++ === 0 ? { hosts: [host('build-mac', 20, 8, at)], pinnedHost: 'build-mac' } : undefined),
    now: () => at,
  }, 1)
  expect(passes).toBeGreaterThanOrEqual(2) // the decision pass, then the dispatch re-admission
  expect(starts).toHaveLength(1)
  expect(starts[0]?.host).toBeUndefined()
  expect(selected).toEqual([])
}, 60_000)

it('gives the seat of a row no host can take to the row behind it, with that row\'s own host', async () => {
  const at = Date.now()
  const hosts = [host('build-mac', 4, 8, at), host('linux-box', 40, 10, at)]
  const { starts, selected } = await runDaemon({
    rows: ['row-0', 'row-1'],
    placement: (task) => ({ hosts, pinnedHost: String(task.id) === 'row-0' ? 'build-mac' : 'linux-box' }),
    now: () => at,
  }, 1)
  expect(starts.map((request) => [request.name, request.host])).toEqual([['row-1', 'linux-box']])
  expect(selected).toEqual(['linux-box'])
}, 60_000)
