import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'

/**
 * A lane's own seats reach admission. An adopted night lane carries `concurrency: 8` and a Claude
 * cap of 8; without them the daemon would admit at most the scheduler's default 5 tasks, and only 2
 * Claude tasks, its default Claude cap.
 */
it('starts as many Claude rows as a plain lane carries seats for, not the default caps', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-lane-seat-admission-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const work = join(scratch, 'work')
  await Promise.all([mkdir(home), mkdir(join(folder, 'queue', 'night'), { recursive: true }), mkdir(work)])
  const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, home)
  config.pools = { ...config.pools, claude: { ...config.pools?.['claude'], concurrency: 8 } }
  const night = config.lanes.find((lane) => lane.name === 'night')!
  Object.assign(night, { concurrency: 8, poolCaps: { claude: 8 } })
  await writeConfig(config)
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify(Array.from({ length: 10 }, (_, index) => ({
    name: `row-${index}`, brief: 'Do the row.', cwd: work, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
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
    session = await boot(['--config', folder, '--lane', 'night', '--run', 'night-seats'], { HOME: home, XDG_STATE_HOME: state }, {
      locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
      taskAdapters: { claude: adapter },
      sendPrompt: async () => undefined,
      hasTaskPane: async () => true,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      probeHarness: async () => { throw new Error('no Herdr in this test') },
      measureDisk: async () => 1n << 50n,
    })
    // Ticks as `bin.ts` polls; more than enough for every seat to fill.
    for (let tick = 0; tick < 12; tick += 1) {
      await session.readInputs()
      await session.observeTasks()
      await session.dispatch(await session.nextDecision())
    }
    expect(starts).toHaveLength(8)
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
}, 60_000)
