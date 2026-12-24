import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { absPath, instant } from '../../../packages/deciding/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { scratchDaemon } from './support/scratch-daemon.js'

vi.mock('node:fs/promises', { spy: true })

it('keeps a quiet minute free of log reads, replays and repeated refusals', async () => {
  const replays = vi.spyOn(FileEventLog.prototype, 'replay')
  const daemon = await scratchDaemon('quiet-minute')
  const { session, folder } = daemon
  const queue = join(folder, 'queue', 'night', 'tasks.json')
  const tick = async () => {
    daemon.advance(1_000)
    await session.readInputs()
    await session.observeTasks()
    const decision = await session.nextDecision()
    await session.reportBlocked()
    await session.dispatch(decision)
  }
  try {
    await mkdir(join(folder, 'queue', 'night'), { recursive: true })
    await writeFile(queue, '[]')
    await daemon.add({
      id: 'waiting', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Wait for the marker.',
      agent: { kind: 'claude' }, preconditions: [{ kind: 'file-exists', glob: join(folder, 'marker') }],
    })
    for (let i = 0; i < 5; i++) await tick()
    const before = await session.log.events()
    const lineCount = async () => (await readFile(session.log.path, 'utf8')).trimEnd().split('\n').length
    const lines = await lineCount()
    expect(before.filter(event => event.kind === 'run.no_room')).toHaveLength(1)
    const seed = replays.mock.calls.at(-1)![0]
    replays.mockClear()
    vi.mocked(readFile).mockClear()
    for (let i = 0; i < 60; i++) await tick()
    expect(await session.log.events()).toHaveLength(before.length)
    expect(replays.mock.calls.length).toBe(0)
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === session.log.path || path === queue)).toHaveLength(0)

    expect(await lineCount()).toBe(lines)
    await writeFile(queue, JSON.stringify([{ name: 'new-row', cwd: folder, brief: 'A new task.', lock: null,
      plan_minutes: 5, budget_minutes: 10, cost_budget: 1 }]))
    await session.readInputs()
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === queue)).toHaveLength(1)
    expect(session.state.queue.some(task => task.id === 'new-row')).toBe(true)
    const event = await session.log.append({ kind: 'daemon.fault_observed', at: instant(daemon.clock()), operation: 'test', message: 'changed' })
    await session.readInputs()
    expect(session.state.recent.at(-1)).toEqual(event)
    expect(before).not.toContainEqual(event)
    expect(replays.mock.calls.length).toBe(0)

    const root = absPath(dirname(dirname(dirname(session.log.path))))
    await writeFile(join(root, 'control', 'stop.json'), JSON.stringify({
      kind: 'control', verb: 'stop', origin: { kind: 'human', via: 'cli' }, runId: session.run,
    }))
    await session.readInputs()
    expect(session.state.stopped).toMatchObject({ by: { kind: 'human', via: 'cli' } })
    const fresh = await FileEventLog.open(root, session.run)
    try {
      expect(await fresh.replay(seed)).toEqual(session.state)
      expect(await fresh.events()).toEqual(await session.log.events())
      const external = await fresh.append({ kind: 'daemon.fault_observed', at: instant(daemon.clock()), operation: 'test', message: 'external' })
      expect((await session.log.events()).at(-1)).toEqual(external)
      expect(await session.log.replay(seed)).toEqual(await fresh.replay(seed))
    } finally {
      await fresh.close()
    }
  } finally {
    vi.restoreAllMocks()
    await daemon.close()
  }
})
