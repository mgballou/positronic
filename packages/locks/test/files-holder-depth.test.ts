import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { LockFormatRefused, LockUnreadable, parseLock } from '../src/index.js'
import {
  beat,
  clearIfDead,
  publish,
  readAt,
  readRaw,
  releaseIfToken,
  takeExclusive,
  type LockContext,
} from '../src/files.js'
import { elapsedSeconds, holderIsDead, processStartedAt, type ProcessProbe } from '../src/holder.js'
import { serializeLock } from '../src/record.js'
import { deadPid, handRecord, ownStarted, useRoot, writeLock } from './helpers.js'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: vi.fn(() => '01:02') }
})

const box = useRoot()
const lockPath = (): string => join(box.root, 'gpu.json')
const lock = (over: Record<string, unknown> = {}) => handRecord(over)
const liveProbe = { alive: () => true, startedAt: () => ownStarted() }
const context = (probe: ProcessProbe = liveProbe): LockContext => ({
  probe,
  stamp: () => ({
    token: randomUUID(),
    pid: process.pid,
    started: ownStarted(),
    instance: 'test',
    acquired: 10,
    heartbeat: 10,
  }),
})

describe('lock files on disk', () => {
  it('reads a missing lock as free, and refuses empty or malformed contents', async () => {
    expect(await readAt(lockPath())).toBeNull()

    await writeFile(lockPath(), '')
    await expect(readAt(lockPath())).rejects.toBeInstanceOf(LockUnreadable)
    await writeFile(lockPath(), '{')
    await expect(readAt(lockPath())).rejects.toBeInstanceOf(LockUnreadable)
  })

  it('distinguishes a directory lock from an unreadable path', async () => {
    await mkdir(lockPath())
    await expect(readRaw(lockPath())).rejects.toBeInstanceOf(LockFormatRefused)

    const ancestor = join(box.root, 'file')
    await writeFile(ancestor, 'not a directory')
    await expect(readRaw(join(ancestor, 'gpu.json'))).rejects.toMatchObject({ code: 'ENOTDIR' })
  })

  it('publishes once and leaves no draft after a competing take', async () => {
    const body = serializeLock(parseLock(lockPath(), JSON.stringify(lock())))

    expect(await publish(lockPath(), body)).toBe(true)
    expect(await publish(lockPath(), body)).toBe(false)
    expect(await readFile(lockPath(), 'utf8')).toBe(body)
    expect(await readdir(box.root)).toEqual(['gpu.json'])
  })

  it('releases only the matching token and reports an absent file', async () => {
    const held = lock()
    await writeLock(lockPath(), held)

    expect(await releaseIfToken(lockPath(), randomUUID())).toBe('held-by-another')
    expect(await readAt(lockPath())).not.toBeNull()
    expect(await releaseIfToken(lockPath(), String(held['token']))).toBe('released')
    expect(await releaseIfToken(lockPath(), String(held['token']))).toBe('absent')
  })
})

describe('heartbeat files', () => {
  it('replaces heartbeats atomically while readers parse every version', async () => {
    const held = lock()
    await writeLock(lockPath(), held)
    const token = String(held['token'])

    const writes = Array.from({ length: 20 }, (_, index) => beat(lockPath(), token, 100 + index))
    const reads = Array.from({ length: 20 }, async () => {
      const seen = await readAt(lockPath())
      expect(seen?.record.token).toBe(token)
      return seen?.record.heartbeat
    })

    expect(await Promise.all(writes)).toEqual(Array(20).fill(true))
    expect(await Promise.all(reads)).toHaveLength(20)
    expect((await readAt(lockPath()))?.record.heartbeat).toBeGreaterThanOrEqual(100)
    expect((await readdir(box.root)).sort()).toEqual(['gpu.json'])
  })

  it('returns false when a heartbeat does not belong to this token or file', async () => {
    expect(await beat(lockPath(), randomUUID(), 20)).toBe(false)
    const held = lock()
    await writeLock(lockPath(), held)

    expect(await beat(lockPath(), randomUUID(), 20)).toBe(false)
    expect((await readAt(lockPath()))?.record.heartbeat).toBe(1)
  })
})

describe('dead holder cleanup', () => {
  it('leaves a replacement lock alone when it changes during takeover', async () => {
    const stale = lock({ pid: deadPid() })
    const fresh = lock()
    const raw = JSON.stringify(fresh)
    await writeLock(lockPath(), stale)
    let replaced = false
    const ctx: LockContext = {
      ...context({ alive: () => false, startedAt: () => null }),
      stamp: () => {
        if (!replaced) {
          replaced = true
          writeFileSync(lockPath(), raw)
        }
        return context().stamp()
      },
    }

    expect(await clearIfDead(lockPath(), ctx)).toEqual([])
    expect(await readFile(lockPath(), 'utf8')).toBe(raw)
    expect(await readdir(box.root)).toEqual(['gpu.json'])
  })

  it('clears a dead holder and refuses to take a live one', async () => {
    await writeLock(lockPath(), lock({ pid: deadPid() }))
    expect(await clearIfDead(lockPath(), context({ alive: () => false, startedAt: () => null }))).toHaveLength(1)
    expect(await readAt(lockPath())).toBeNull()

    const live = lock()
    await writeLock(lockPath(), live)
    const taking = await takeExclusive(
      lockPath(),
      parseLock(lockPath(), JSON.stringify(lock())),
      context(),
    )
    expect(taking).toEqual({ kind: 'busy', holder: parseLock(lockPath(), JSON.stringify(live)) })
  })
})

describe('process start readings', () => {
  it('parses POSIX elapsed times and rejects malformed ones', () => {
    expect(elapsedSeconds('12:34')).toBe(754)
    expect(elapsedSeconds('2-03:04:05')).toBe(183845)
    expect(elapsedSeconds('not elapsed')).toBeNull()
  })

  it('converts a process elapsed time into a start and rejects invalid pids', () => {
    const now = Date.now()
    const started = processStartedAt(42)

    expect(started).not.toBeNull()
    expect(started).toBeGreaterThanOrEqual(now - 62_000)
    expect(started).toBeLessThanOrEqual(now - 62_000 + 50)
    expect(processStartedAt(0)).toBeNull()
  })

  it('reads its own process start without spawning ps', () => {
    vi.mocked(execFileSync).mockClear()
    expect(processStartedAt(process.pid)).not.toBeNull()
    expect(execFileSync).not.toHaveBeenCalled()
  })

  it('treats a gone process as dead and an unreadable live start as live', () => {
    expect(holderIsDead({ pid: 42, started: 1 }, { alive: () => false, startedAt: () => null })).toBe(true)
    expect(holderIsDead({ pid: 42, started: 1 }, { alive: () => true, startedAt: () => null })).toBe(false)
    expect(
      holderIsDead({ pid: 42, started: 1 }, {
        alive: () => true,
        startedAt: () => {
          throw new Error('start time unavailable')
        },
      }),
    ).toBe(false)
  })
})
