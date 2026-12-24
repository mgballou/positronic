import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { absPath, eventId, instant, runId } from '../../../packages/deciding/src/index.js'
import type { Event, EventDraft, RunState } from '../../../packages/deciding/src/index.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { LogUnavailable } from '../../../packages/store/src/errors.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { HeldEventLog } from '../src/held-log.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

const enospc = (detail = 'no space left on device') => Object.assign(new Error(detail), { code: 'ENOSPC' })

async function realFixture() {
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  const root = await actual.mkdtemp(join(tmpdir(), 'positronic-disk-full-hold-'))
  const run = runId('disk-full-real')
  const handles: fs.FileHandle[] = []
  let onWrite: ((data: string, realWrite: () => Promise<unknown>) => Promise<unknown>) | undefined
  let onSync: ((realSync: () => Promise<void>) => Promise<void>) | undefined
  vi.mocked(fs.open).mockImplementation((async (...args: Parameters<typeof fs.open>) => {
    const handle = await actual.open(...args)
    if (String(args[0]).endsWith('log.jsonl')) {
      handles.push(handle)
      const realWrite = handle.write.bind(handle)
      const realSync = handle.sync.bind(handle)
      vi.spyOn(handle, 'write').mockImplementation((async (...writeArgs: unknown[]) => {
        const call = () => (realWrite as (...a: unknown[]) => Promise<unknown>)(...writeArgs)
        return onWrite === undefined ? call() : onWrite(String(writeArgs[0] ?? ''), call)
      }) as typeof handle.write)
      vi.spyOn(handle, 'sync').mockImplementation(async () =>
        onSync === undefined ? realSync() : onSync(realSync),
      )
    }
    return handle
  }) as typeof fs.open)
  const open = () => FileEventLog.open(absPath(root), run)
  return {
    root,
    run,
    handles,
    open,
    setOnWrite: (fn: typeof onWrite) => { onWrite = fn },
    setOnSync: (fn: typeof onSync) => { onSync = fn },
    cleanup: () => actual.rm(root, { recursive: true, force: true }),
  }
}

afterEach(async () => {
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  vi.restoreAllMocks()
  vi.mocked(fs.open).mockReset()
  vi.mocked(fs.open).mockImplementation(actual.open)
})

function memoryLog(append: (draft: EventDraft) => Promise<Event>): EventLog & { readonly path: string; close(): Promise<void> } {
  return {
    path: '/memory/log',
    append,
    events: async () => [],
    replay: async (seed: RunState) => seed,
    close: async () => {},
  }
}

function event(draft: EventDraft, ordinal: number): Event {
  return { ...draft, id: eventId(String(ordinal).padStart(12, '0')) } as Event
}

describe('HeldEventLog', () => {
  it('retries ENOSPC with backoff and flushes held drafts once in order between disk markers', async () => {
    const written: EventDraft[] = []
    const delays: number[] = []
    let available = false
    let clock = 1_000
    const log = memoryLog(async (draft) => {
      if (!available) throw LogUnavailable.cannotWrite('/memory/log', 'disk full', 'ENOSPC')
      written.push(draft)
      return event(draft, written.length)
    })
    const held = new HeldEventLog(log, {
      initialBackoffMs: 10,
      maximumBackoffMs: 100,
      now: () => clock,
      sleep: async (milliseconds) => {
        delays.push(milliseconds)
        if (delays.length === 2) {
          clock = 1_035
          available = true
        }
      },
    })
    const first: EventDraft = { kind: 'run.started', at: instant(1_001), origin: { kind: 'schedule' }, causedBy: null }
    const second: EventDraft = { kind: 'phase.entered', at: instant(1_002), origin: { kind: 'schedule' }, causedBy: null, phase: 'armed', from: 'idle' }
    const third: EventDraft = { kind: 'daemon.fault_observed', at: instant(1_003), operation: 'poll', message: 'delayed' }

    const results = await Promise.all([held.append(first), held.append(second), held.append(third)])

    expect(results).toHaveLength(3)
    expect(delays).toEqual([10, 20])
    expect(written.map((draft) => draft.kind)).toEqual([
      'disk.full', 'run.started', 'phase.entered', 'daemon.fault_observed', 'disk.recovered',
    ])
    expect(written[0]).toMatchObject({ kind: 'disk.full', since: instant(1_000) })
    expect(written[4]).toMatchObject({ kind: 'disk.recovered', duration: 35 })
  })

  it('rejects non-ENOSPC errors without entering disk hold', async () => {
    const failure = LogUnavailable.cannotWrite('/memory/log', 'permission denied', 'EACCES')
    const sleep = vi.fn(async () => {})
    const held = new HeldEventLog(memoryLog(async () => { throw failure }), { sleep })

    await expect(held.append({
      kind: 'run.started', at: instant(1_000), origin: { kind: 'schedule' }, causedBy: null,
    })).rejects.toBe(failure)
    expect(sleep).not.toHaveBeenCalled()
  })
})

it('recovers from before-write and partial-write ENOSPC on real FileEventLog without corrupting or duplicating', async () => {
    const fx = await realFixture()
    try {
      const log = await fx.open()
      let mode: 'before' | 'partial' | 'ok' = 'before'
      let clock = 2_000
      fx.setOnWrite(async (data, realWrite) => {
        if (mode === 'before') throw enospc('before write')
        if (mode === 'partial') {
          await fs.appendFile(log.path, data.slice(0, Math.max(1, Math.floor(data.length / 2))))
          throw enospc('partial write')
        }
        return realWrite()
      })
      let sleeps = 0
      const held = new HeldEventLog(log, {
        initialBackoffMs: 5,
        maximumBackoffMs: 20,
        now: () => clock,
        reopen: fx.open,
        sleep: async () => {
          sleeps += 1
          clock += 10
          if (sleeps === 1) mode = 'partial'
          else if (sleeps === 2) mode = 'ok'
        },
      })
      const first: EventDraft = { kind: 'run.started', at: instant(2_001), origin: { kind: 'schedule' }, causedBy: null }
      const second: EventDraft = { kind: 'daemon.fault_observed', at: instant(2_002), operation: 'poll', message: 'held' }
      const [ev1, ev2] = await Promise.all([held.append(first), held.append(second)])
      await held.close()

      const reopened = await fx.open()
      const events = await reopened.events()
      await reopened.close()
      expect(events.map((e) => e.kind)).toEqual(['disk.full', 'run.started', 'daemon.fault_observed', 'disk.recovered'])
      expect(ev1.id).toBe('000000000002')
      expect(ev2.id).toBe('000000000003')
    } finally {
      await fx.cleanup()
    }
  })

  it('does not duplicate a complete write whose sync() failed with ENOSPC on real FileEventLog', async () => {
    const fx = await realFixture()
    try {
      const log = await fx.open()
      let syncFailsLeft = 2 // initial append sync + first reopen sync check
      let clock = 3_000
      fx.setOnSync(async (realSync) => {
        if (syncFailsLeft > 0) {
          syncFailsLeft -= 1
          throw enospc('sync failed after complete write')
        }
        await realSync()
      })
      const held = new HeldEventLog(log, {
        initialBackoffMs: 5,
        maximumBackoffMs: 20,
        now: () => clock,
        reopen: fx.open,
        sleep: async () => { clock += 15 },
      })
      const first: EventDraft = { kind: 'run.started', at: instant(3_001), origin: { kind: 'schedule' }, causedBy: null }
      const second: EventDraft = { kind: 'daemon.fault_observed', at: instant(3_002), operation: 'poll', message: 'after' }
      const [ev1, ev2] = await Promise.all([held.append(first), held.append(second)])
      await held.close()

      const reopened = await fx.open()
      const events = await reopened.events()
      await reopened.close()
      expect(events.map((e) => [e.id, e.kind])).toEqual([
        ['000000000001', 'run.started'],
        ['000000000002', 'disk.full'],
        ['000000000003', 'daemon.fault_observed'],
        ['000000000004', 'disk.recovered'],
      ])
      expect(ev1.id).toBe('000000000001')
      expect(ev2.id).toBe('000000000003')
    } finally {
      await fx.cleanup()
    }
  })

  it('does not duplicate disk.full or disk.recovered when sync() fails after writing each marker', async () => {
    const fx = await realFixture()
    try {
      const log = await fx.open()
      let failInitialWrite = true
      let failFullSync = true
      let failRecoveredSync = true
      let lastWritten = ''
      let clock = 4_000
      fx.setOnWrite(async (data, realWrite) => {
        if (failInitialWrite) {
          failInitialWrite = false
          throw enospc('initial write full')
        }
        lastWritten = data
        return realWrite()
      })
      fx.setOnSync(async (realSync) => {
        if (failFullSync && lastWritten.includes('"disk.full"')) {
          failFullSync = false
          throw enospc('disk.full sync failed')
        }
        if (failRecoveredSync && lastWritten.includes('"disk.recovered"')) {
          failRecoveredSync = false
          throw enospc('disk.recovered sync failed')
        }
        await realSync()
      })
      const held = new HeldEventLog(log, {
        initialBackoffMs: 5,
        maximumBackoffMs: 20,
        now: () => clock,
        reopen: fx.open,
        sleep: async () => { clock += 10 },
      })
      const ev = await held.append({ kind: 'run.started', at: instant(4_001), origin: { kind: 'schedule' }, causedBy: null })
      await held.close()

      const reopened = await fx.open()
      const events = await reopened.events()
      await reopened.close()
      expect(events.map((e) => [e.id, e.kind])).toEqual([
        ['000000000001', 'disk.full'],
        ['000000000002', 'run.started'],
        ['000000000003', 'disk.recovered'],
      ])
      expect(ev.id).toBe('000000000002')
    } finally {
      await fx.cleanup()
    }
  })

it.each(['ordinary append', 'disk.full', 'queued append', 'disk.recovered'])(
  'reopens before reusing a writer whose sync failed during %s',
  async (stage) => {
    const fx = await realFixture()
    const held = new HeldEventLog(await fx.open(), { reopen: fx.open, sleep: async () => {} })
    try {
      let startedRecovery = false
      let lastWritten = ''
      fx.setOnWrite(async (data, write) => {
        if (stage !== 'ordinary append' && !startedRecovery) {
          startedRecovery = true
          throw enospc()
        }
        lastWritten = data
        return write()
      })
      const kind = stage === 'disk.full' || stage === 'disk.recovered' ? stage : 'run.started'
      fx.setOnSync(async (sync) => {
        if (lastWritten.includes(`"kind":"${kind}"`)) {
          fx.setOnSync(undefined)
          throw Object.assign(new Error('sync failed'), { code: 'EIO' })
        }
        await sync()
      })

      const first = held.append({ kind: 'run.started', at: instant(1), origin: { kind: 'schedule' }, causedBy: null })
      // A failed recovery marker does not reject an append already flushed before it.
      if (stage === 'disk.recovered') await first
      else await expect(first).rejects.toThrow('sync failed')
      const before = await held.events()
      const diagnostic = { kind: 'daemon.fault_observed', at: instant(2), operation: 'poll', message: 'test fault' } as const
      await held.appendFault(diagnostic, async () => true)
      expect(await held.events()).toEqual(before)

      await held.append(diagnostic)
      const events = await held.events()
      expect(events).toHaveLength(before.length + 1)
      expect(new Set(events.map(event => event.id)).size).toBe(events.length)
    } finally {
      await held.close()
      await fx.cleanup()
    }
  },
)
