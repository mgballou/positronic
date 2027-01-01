import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MIN_FREE_DISK_BYTES, runWithDiskGate } from '../../apps/cli/src/machine-guards.js'

import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { boot } from '../../apps/daemon/src/main.js'
import type { DaemonSession } from '../../apps/daemon/src/main.js'
import { machineLocks } from '../../packages/locks/src/index.js'

describe('FM-MC-03: a large output does not fill the disk', () => {
  it('holds the output below 1 GiB free and starts it at the threshold', async () => {
    expect(MIN_FREE_DISK_BYTES).toBe(1024n ** 3n)

    let freeBytes = MIN_FREE_DISK_BYTES - 1n
    const writes: string[] = []
    const measure = async () => freeBytes
    const writeLargeOutput = () => {
      writes.push('film.mp4')
      return 'film.mp4'
    }

    expect(await runWithDiskGate('film', measure, writeLargeOutput)).toEqual({
      kind: 'held',
      why: 'disk-low',
      freeBytes,
      requiredBytes: MIN_FREE_DISK_BYTES,
    })
    expect(writes).toEqual([])

    freeBytes = MIN_FREE_DISK_BYTES
    expect(await runWithDiskGate('film', measure, writeLargeOutput)).toEqual({
      kind: 'started',
      value: 'film.mp4',
    })
    expect(writes).toEqual(['film.mp4'])
  })
})

it('holds the next large-output row when free space drops during an active run', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-disk-drop-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const queue = join(folder, 'queue', 'night', 'rows.json')
  let freeBytes = 2n * MIN_FREE_DISK_BYTES
  let session: DaemonSession | undefined
  const starts: string[] = []
  try {
    await Promise.all([mkdir(home), mkdir(dirname(queue), { recursive: true })])
    const answers = ['disk-guard', folder, 'claude', 'claude', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '00:00', on: true, concurrency: 2 })
    await writeConfig(config)
    const row = (name: string) => ({
      name, cwd: folder, brief: 'Write a large output.', lock: null, plan_minutes: 10,
      budget_minutes: 20, cost_budget: 1, large_output: true, agent: { model: 'sonnet' },
    })
    const first = row('first')
    await writeFile(queue, JSON.stringify([first]))
    session = await boot(['--config', folder, '--lane', 'night', '--run', 'disk-drop'], {
      HOME: home, XDG_STATE_HOME: state,
    }, {
      locks: machineLocks({ instance: config.name, root: join(state, 'locks') }),
      measureDisk: async () => freeBytes,
      taskAdapters: { claude: {
        async start(request) {
          starts.push(request.name!)
          return { runner: `fake:${request.name}` }
        },
        readiness: () => ({ kind: 'ready' }),
        usage: () => null,
      } },
      hasTaskPane: async () => true,
      observePane: async () => ({ kind: 'open', screen: 'Writing the output', working: true }),
      sendPrompt: async () => undefined,
      probeHarness: async () => { throw new Error('no Herdr in this guard') },
    })
    const tick = async (run: DaemonSession) => {
      await run.readInputs()
      await run.observeTasks()
      await run.dispatch(await run.nextDecision())
    }
    await tick(session)
    expect(starts).toEqual(['first'])

    freeBytes = MIN_FREE_DISK_BYTES - 1n
    await writeFile(queue, JSON.stringify([first, row('second')]))
    await tick(session)
    expect(starts).toEqual(['first'])
    expect(session.state.running.map(({ task }) => task.id)).toEqual(['first'])
    expect(await session.log.events()).toContainEqual(expect.objectContaining({
      kind: 'task.held', task: 'second', why: 'disk-low',
    }))

    freeBytes = MIN_FREE_DISK_BYTES
    await tick(session)
    expect(starts).toEqual(['first', 'second'])
    expect(session.state.runId).toBe('disk-drop')
    expect(await session.log.events()).toContainEqual(expect.objectContaining({
      kind: 'task.unheld', task: 'second',
    }))
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
