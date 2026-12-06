/**
 * Acceptance: an older lock format is refused, never ignored.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { LOCK_FORMAT, LockFormatRefused, LockUnreadable, machineLocks, parseLock, repoIdentity } from '../src/index.js'
import { repoFolder } from '../src/layout.js'
import { deadPid, handRecord, useRoot, writeLock } from './helpers.js'

const box = useRoot()
const gpu = { kind: 'resource', resource: 'gpu' } as const
const gpuFile = (): string => join(box.root, 'resources', 'gpu.json')
const locks = () => machineLocks({ root: box.root, instance: 'here' })

describe('a lock in an older format', () => {
  it('refuses the take, and leaves the file where it is', async () => {
    const old = JSON.stringify(handRecord({ format: LOCK_FORMAT - 1, pid: deadPid() }))
    await writeLock(gpuFile(), old)

    await expect(locks().acquire(gpu)).rejects.toBeInstanceOf(LockFormatRefused)
    expect(await readFile(gpuFile(), 'utf8')).toBe(old)
  })

  /** assistant-core's claim: a pid and a run, no format at all. */
  it('refuses a record with no format', async () => {
    await writeLock(gpuFile(), { run: 'r-1', pid: deadPid(), at: 1 })

    await expect(locks().acquire(gpu)).rejects.toThrow(/lock format \(none\)/)
  })

  /** assistant-core's repo lock was a directory made by `mkdir`. */
  it('refuses a lock that is a directory', async () => {
    await mkdir(gpuFile(), { recursive: true })

    await expect(locks().acquire(gpu)).rejects.toThrow(/lock format a directory/)
  })

  it('refuses it on release, on clearing and on reading', async () => {
    await writeLock(gpuFile(), handRecord({ format: 0 }))
    const engine = locks()

    await expect(engine.release(gpuFile(), 'any')).rejects.toBeInstanceOf(LockFormatRefused)
    await expect(engine.clearDead(gpu)).rejects.toBeInstanceOf(LockFormatRefused)
    await expect(engine.holders(gpu)).rejects.toBeInstanceOf(LockFormatRefused)
  })

  it('refuses an old sub-lock among a repo\'s locks', async () => {
    const repo = repoIdentity(join(box.root, 'checkout'))
    const old = handRecord({ format: 0, kind: 'sub', repo, paths: ['src'], resource: undefined })
    await writeLock(join(repoFolder(box.root, repo), `sub-${String(old['token'])}.json`), old)

    await expect(locks().acquire({ kind: 'repo', repo })).rejects.toBeInstanceOf(LockFormatRefused)
  })
})

describe('a lock in a newer format', () => {
  it('is refused the same way', async () => {
    await writeLock(gpuFile(), handRecord({ format: LOCK_FORMAT + 1 }))

    await expect(locks().acquire(gpu)).rejects.toBeInstanceOf(LockFormatRefused)
  })
})

describe('a lock in this format that does not match the record', () => {
  it('refuses an unknown key', () => {
    const raw = JSON.stringify(handRecord({ lane: 'night' }))

    expect(() => parseLock('x.json', raw)).toThrow(LockUnreadable)
  })

  it('refuses a missing holder field', () => {
    const raw = JSON.stringify(handRecord({ started: undefined }))

    expect(() => parseLock('x.json', raw)).toThrow(LockUnreadable)
  })

  it('refuses text that is not JSON', async () => {
    await writeLock(gpuFile(), '{"format": 1, "tok')

    await expect(locks().acquire(gpu)).rejects.toBeInstanceOf(LockUnreadable)
  })
})
