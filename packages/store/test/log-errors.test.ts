import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { absPath, instant, runId } from '@positronic/deciding'
import type { EventDraft } from '@positronic/deciding'
import { LogClosed, StoreError } from '../src/errors.js'
import { FileEventLog } from '../src/file-event-log.js'

// Inject failures at the filesystem boundary while keeping real files and handles.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

const RUN = runId('log-failures')
const STARTED: EventDraft = {
  kind: 'run.started', at: instant(1_000), origin: { kind: 'schedule' }, causedBy: null,
}
let root = ''
const logs: FileEventLog[] = []

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'positronic-log-errors-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(fs.open).mockReset()
  vi.mocked(fs.open).mockImplementation((await vi.importActual<typeof fs>('node:fs/promises')).open)
  await Promise.all(logs.splice(0).map((log) => log.close()))
  await fs.rm(root, { recursive: true, force: true })
})

async function openLog(): Promise<FileEventLog> {
  const log = await FileEventLog.open(absPath(root), RUN)
  logs.push(log)
  return log
}

describe('typed log failures', () => {
  it('reports a blocked run directory without overwriting the obstruction', async () => {
    await fs.writeFile(join(root, 'runs'), 'keep this file')
    await expect(openLog()).rejects.toMatchObject({
      name: 'LogUnavailable', kind: 'log-unavailable', code: expect.any(String),
      message: expect.stringContaining('could not be opened'),
    })
    expect(await fs.readFile(join(root, 'runs'), 'utf8')).toBe('keep this file')
  })

  it('refuses a directory at the log path', async () => {
    const path = FileEventLog.pathFor(absPath(root), RUN)
    await fs.mkdir(path, { recursive: true })
    await expect(openLog()).rejects.toMatchObject({
      name: 'LogUnavailable', kind: 'log-unavailable', code: 'EISDIR',
      message: expect.stringContaining(`The log at ${path} could not be opened`),
    })
    expect((await fs.stat(path)).isDirectory()).toBe(true)
  })

  it('preserves the original errno when opening the log fails', async () => {
    vi.mocked(fs.open).mockRejectedValueOnce(Object.assign(new Error('access denied'), { code: 'EACCES' }))
    const path = FileEventLog.pathFor(absPath(root), RUN)
    await expect(openLog()).rejects.toMatchObject({
      name: 'LogUnavailable', kind: 'log-unavailable', code: 'EACCES',
      message: `The log at ${path} could not be opened: access denied`,
    })
    expect(await fs.readdir(dirname(path))).toEqual([])
  })
})

describe('log writes and recovery', () => {
  it('scans the replacement it opens and leaves the old torn tail untouched', async () => {
    const first = await openLog()
    const event = await first.append(STARTED)
    await first.close()
    const line = `${JSON.stringify(event)}\n`
    const oldBytes = `${line}{"kind":`
    const replacement = line + JSON.stringify({ ...event, id: '000000000002' }) + '\n'
    await fs.writeFile(first.path, oldBytes)
    const actual = await vi.importActual<typeof fs>('node:fs/promises')
    vi.mocked(fs.open).mockImplementationOnce(async (path, flags, mode) => {
      await fs.rename(first.path, `${first.path}.moved`)
      await fs.writeFile(first.path, replacement)
      return actual.open(path, flags, mode)
    })

    const reopened = await FileEventLog.open(absPath(root), RUN, { create: false })
    logs.push(reopened)
    expect(reopened.droppedTail).toBe(false)
    expect(await fs.readFile(`${first.path}.moved`, 'utf8')).toBe(oldBytes)
    expect(await fs.readFile(first.path, 'utf8')).toBe(replacement)
    expect((await reopened.append(STARTED)).id).toBe('000000000003')
  })

  it('rejects every append after close and leaves the committed log intact', async () => {
    const log = await openLog()
    const committed = await log.append(STARTED)
    await log.close()
    await log.close()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rejected = log.append(STARTED)
      await expect(rejected).rejects.toBeInstanceOf(StoreError)
      await expect(rejected).rejects.toBeInstanceOf(LogClosed)
      await expect(rejected).rejects.toMatchObject({
        name: 'LogClosed', kind: 'log-closed',
        message: `The log at ${log.path} is closed and takes no more events.`,
      })
    }
    expect(log.appended).toBe(1)
    expect(await log.events()).toEqual([committed])
  })

  it('does not consume an ordinal or poison later appends after a write failure', async () => {
    const log = await openLog()
    const handle = await vi.mocked(fs.open).mock.results[0]!.value
    vi.spyOn(handle, 'write').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    await expect(log.append(STARTED)).rejects.toMatchObject({
      name: 'LogUnavailable', kind: 'log-unavailable', code: 'ENOSPC',
      message: `The log at ${log.path} could not be written: disk full`,
    })
    expect(log.appended).toBe(0)
    expect(await log.events()).toEqual([])
    const committed = await log.append(STARTED)
    expect(committed.id).toBe('000000000001')
    expect(await log.events()).toEqual([committed])
  })

  it('rejects an append whose file is moved away while it syncs', async () => {
    const log = await openLog()
    const handle = await vi.mocked(fs.open).mock.results[0]!.value
    const sync = handle.sync.bind(handle)
    vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
      await sync()
      await fs.rename(log.path, `${log.path}.moved`)
    })
    await expect(log.append(STARTED)).rejects.toMatchObject({ name: 'LogUnavailable', code: 'ENOENT' })
    expect(log.appended).toBe(0)
  })

  it('reports a failed sync rather than acknowledging a durable append', async () => {
    const log = await openLog()
    const handle = await vi.mocked(fs.open).mock.results[0]!.value
    vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('sync failed'))
    await expect(log.append(STARTED)).rejects.toMatchObject({
      name: 'LogUnavailable', kind: 'log-unavailable', code: undefined,
      message: `The log at ${log.path} could not be written: sync failed`,
    })
    expect(log.appended).toBe(0)
  })
})
