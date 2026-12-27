import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { absPath, instant } from '../../../packages/deciding/src/index.js'
import { MalformedLogLine } from '../../../packages/deciding/src/errors.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { lengthenLog } from './support/log-reads.js'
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
      const freshState = await fresh.replay(seed)
      expect(session.state).toEqual(freshState)
      expect(await session.log.replay(seed)).toEqual(freshState)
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

it('copies a long log once for a burst of appends', async () => {
  const daemon = await scratchDaemon('append-burst')
  const { log } = daemon.session
  const iterate = Array.prototype[Symbol.iterator]
  try {
    await lengthenLog(log, 1_000, daemon.clock())
    const before = await log.events()
    let copies = 0
    Array.prototype[Symbol.iterator] = function (this: unknown[]) {
      if (this.length >= 1_000) copies += 1
      return iterate.call(this)
    }
    const written = []
    for (let i = 0; i < 8; i++) {
      written.push(await log.append({ kind: 'daemon.fault_observed', at: instant(daemon.clock()), operation: 'test', message: `burst ${i}` }))
    }
    const after = await log.events()
    Array.prototype[Symbol.iterator] = iterate
    expect(copies).toBe(1)
    expect(after).toEqual([...before, ...written])
    expect(await log.events()).toBe(after)
  } finally {
    Array.prototype[Symbol.iterator] = iterate
    await daemon.close()
  }
})

it('holds an appended event once when a read overlaps the append', async () => {
  const daemon = await scratchDaemon('overlapping-read')
  const { log } = daemon.session
  try {
    const before = await log.events()
    const readStore = FileEventLog.prototype.events
    const checkBoundary = FileEventLog.prototype.hasRecordBoundary
    let release = (): void => {}
    const appended = new Promise<void>((resolve) => { release = resolve })
    let overlapping: ReturnType<typeof log.events> | undefined
    // The read starts once the line is on disk and ends after the append has filled the cache.
    vi.spyOn(FileEventLog.prototype, 'events').mockImplementation(async function (this: FileEventLog, onMalformed) {
      const events = await readStore.call(this, onMalformed)
      await appended
      return events
    })
    vi.spyOn(FileEventLog.prototype, 'hasRecordBoundary').mockImplementation(async function (this: FileEventLog, offset) {
      overlapping ??= log.events()
      return checkBoundary.call(this, offset)
    })
    const written = await log.append({ kind: 'daemon.fault_observed', at: instant(daemon.clock()), operation: 'test', message: 'once' })
    release()
    expect(overlapping).toBeDefined()
    expect(await overlapping).toEqual([...before, written])
    expect(await log.events()).toEqual([...before, written])
  } finally {
    vi.restoreAllMocks()
    await daemon.close()
  }
})

it('rejects a previously dropped final line once a control append makes it interior', async () => {
  const replays = vi.spyOn(FileEventLog.prototype, 'replay')
  const daemon = await scratchDaemon('malformed-tail')
  const { session, folder } = daemon
  try {
    await session.readInputs()
    const seed = replays.mock.calls.at(-1)![0]
    await appendFile(session.log.path, '{"kind":\n')
    expect((await session.log.replay(seed)).droppedTail).toBe(true)
    await daemon.add({
      id: 'after-tail', budget: 1, minutes: 5, lock: null, cwd: folder,
      brief: 'Wait for review.', agent: { kind: 'claude' },
    })
    await session.readInputs()
    expect(session.state.queue.some(task => task.id === 'after-tail')).toBe(true)
    const root = absPath(dirname(dirname(dirname(session.log.path))))
    const fresh = await FileEventLog.open(root, session.run)
    try {
      await expect(fresh.replay(seed)).rejects.toThrow(MalformedLogLine)
      await expect(session.readInputs()).rejects.toThrow(MalformedLogLine)
    } finally {
      await fresh.close()
    }
  } finally {
    vi.restoreAllMocks()
    await daemon.close()
  }
})

it.each(['events', 'replay'] as const)('refreshes cached %s after an append joins an unterminated record', async (read) => {
  const replays = vi.spyOn(FileEventLog.prototype, 'replay')
  const daemon = await scratchDaemon('unterminated-tail')
  const { session } = daemon
  try {
    await session.readInputs()
    const seed = replays.mock.calls.at(-1)![0]
    const draft = { kind: 'daemon.fault_observed', at: instant(daemon.clock()), operation: 'test', message: 'external' } as const
    await appendFile(session.log.path, JSON.stringify({ ...draft, id: '000000000099' }))
    if (read === 'events') await session.log.events()
    else expect((await session.log.replay(seed)).droppedTail).toBe(false)

    await session.log.append({ ...draft, message: 'local' })
    const root = absPath(dirname(dirname(dirname(session.log.path))))
    const fresh = await FileEventLog.open(root, session.run)
    try {
      if (read === 'events') expect(await session.log.events()).toEqual(await fresh.events())
      else expect(await session.log.replay(seed)).toEqual(await fresh.replay(seed))
    } finally {
      await fresh.close()
    }
  } finally {
    vi.restoreAllMocks()
    await daemon.close()
  }
})
