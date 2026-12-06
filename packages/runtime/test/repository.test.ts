/**
 * Acceptance: an unreadable file raises. Only a missing one reads as `null`.
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { RecordRefused, RecordUnreadable, repository } from '../src/index.js'
import { useRoot } from './helpers.js'
import { sentinel } from './sentinel.js'

const box = useRoot()
const sentinels = repository('sentinel')
const at = (): string => join(box.root, 'sentinel.json')

describe('reading a record', () => {
  it('reads a missing file as null', async () => {
    expect(await sentinels.read(at())).toBeNull()
  })

  it('reads back what it wrote', async () => {
    await sentinels.write(at(), sentinel('landed'))

    expect(await sentinels.read(at())).toEqual(sentinel('landed'))
    expect(await readFile(at(), 'utf8')).toBe(`${JSON.stringify(sentinel('landed'), null, 2)}\n`)
  })

  it('raises on a file that is not JSON, and leaves it where it is', async () => {
    await writeFile(at(), '{"task": "task-016-repo')

    await expect(sentinels.read(at())).rejects.toThrow(/not JSON/)
    expect(await readFile(at(), 'utf8')).toBe('{"task": "task-016-repo')
  })

  it('raises on a file that fails the schema, unknown keys included', async () => {
    const corrupt = JSON.stringify({ ...sentinel('landed'), typoedStatus: 'done' })
    await writeFile(at(), corrupt)

    await expect(sentinels.read(at())).rejects.toBeInstanceOf(RecordUnreadable)
    expect(await readFile(at(), 'utf8')).toBe(corrupt)
  })

  it('refuses a truncated JSON record and preserves its bytes', async () => {
    const truncated = '{"task":"task-016-repo'
    await writeFile(at(), truncated)

    await expect(sentinels.read(at())).rejects.toMatchObject({ name: 'RecordUnreadable' })
    expect(await readFile(at(), 'utf8')).toBe(truncated)
  })

  it('raises on a folder where the record should be', async () => {
    await mkdir(at())

    const read = sentinels.read(at())
    await expect(read).rejects.toBeInstanceOf(RecordUnreadable)
    await expect(read).rejects.toMatchObject({ code: 'EISDIR' })
  })

  it.skipIf(process.getuid?.() === 0)('raises on a file it may not open', async () => {
    await sentinels.write(at(), sentinel('landed'))
    await chmod(at(), 0o000)

    await expect(sentinels.read(at())).rejects.toMatchObject({ name: 'RecordUnreadable', code: 'EACCES' })
    await chmod(at(), 0o600)
  })
})

describe('writing a record', () => {
  it('refuses a record that fails its schema, and leaves the file alone', async () => {
    await sentinels.write(at(), sentinel('landed'))
    const bad = { ...sentinel('typo'), status: 'finished' } as unknown as ReturnType<typeof sentinel>

    await expect(sentinels.write(at(), bad)).rejects.toBeInstanceOf(RecordRefused)
    expect((await sentinels.read(at()))?.outcome).toBe('landed')
  })

  it('creates a record only where none is', async () => {
    expect(await sentinels.create(at(), sentinel('first'))).toBe(true)
    expect(await sentinels.create(at(), sentinel('second'))).toBe(false)

    expect((await sentinels.read(at()))?.outcome).toBe('first')
  })

  it('takes every kind from the records package', async () => {
    const work = repository('workRecord')
    const path = join(box.root, 'work.json')
    const record = {
      id: 'task-016',
      origin: 'run',
      repo: '/tmp/positronic',
      brief: 'briefs/task-016.md',
      harness: 'codex',
      integrationLane: 'night',
      model: { requested: null, resolved: 'gpt', resolution: 'configured' },
      returnAddress: null,
      state: 'queued',
      createdAt: '2026-10-10T01:00:00-04:00',
      cost: { dollars: null, tokens: null },
      sentinel: null,
    } as const

    await work.write(path, record)
    expect(await work.read(path)).toEqual(record)
    await expect(work.write(path, { ...record, repo: 'relative' })).rejects.toBeInstanceOf(RecordRefused)
  })
})
