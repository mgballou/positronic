/**
 * Acceptance: a dead holder clears by process id and start time.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { machineLocks, repoIdentity } from '../src/index.js'
import { repoFolder } from '../src/layout.js'
import { deadPid, handRecord, ownStarted, useRoot, writeLock } from './helpers.js'

const box = useRoot()
const gpu = { kind: 'resource', resource: 'gpu' } as const
const gpuFile = (): string => join(box.root, 'resources', 'gpu.json')
const HOUR = 60 * 60 * 1000

describe('a holder whose process id is gone', () => {
  it('is cleared on the next take, and the take reports it', async () => {
    const left = handRecord({ pid: deadPid(), heartbeat: 1, acquired: 1 })
    await writeLock(gpuFile(), left)

    const got = await machineLocks({ root: box.root, instance: 'here' }).acquire(gpu)

    expect(got.kind).toBe('held')
    if (got.kind === 'held') expect(got.cleared.map((r) => r.token)).toEqual([left['token']])
  })

  it('is cleared by clearDead without taking the lock', async () => {
    await writeLock(gpuFile(), handRecord({ pid: deadPid() }))
    const locks = machineLocks({ root: box.root, instance: 'here' })

    expect(await locks.clearDead(gpu)).toHaveLength(1)
    expect(await locks.holders(gpu)).toEqual([])
  })
})

describe('a holder whose process id was drawn again', () => {
  /** This process is alive, but it started long after the recorded start. */
  it('is cleared because the start time does not match', async () => {
    await writeLock(gpuFile(), handRecord({ started: ownStarted() - HOUR }))
    const probe = { alive: () => true, startedAt: () => ownStarted() }

    const got = await machineLocks({ root: box.root, instance: 'here', probe }).acquire(gpu)

    expect(got.kind).toBe('held')
  })
})

describe('a live holder', () => {
  it('is never cleared', async () => {
    await writeLock(gpuFile(), handRecord())
    const locks = machineLocks({ root: box.root, instance: 'here' })

    expect((await locks.acquire(gpu)).kind).toBe('busy')
    expect(await locks.clearDead(gpu)).toEqual([])
    expect(await locks.holders(gpu)).toHaveLength(1)
  })

  it('is not cleared when its start cannot be read', async () => {
    await writeLock(gpuFile(), handRecord({ started: 0 }))
    const probe = { alive: () => true, startedAt: () => null }

    const got = await machineLocks({ root: box.root, instance: 'here', probe }).acquire(gpu)

    expect(got.kind).toBe('busy')
  })

  it('is not cleared when the start-time probe throws', async () => {
    await writeLock(gpuFile(), handRecord({ started: 0 }))
    const probe = {
      alive: () => true,
      startedAt: () => {
        throw new Error('ps is unavailable')
      },
    }

    const got = await machineLocks({ root: box.root, instance: 'here', probe }).acquire(gpu)

    expect(got.kind).toBe('busy')
  })

  /** A stale heartbeat is a slow holder, not a dead one. */
  it('is not cleared for an old heartbeat', async () => {
    await writeLock(gpuFile(), handRecord({ heartbeat: 1, acquired: 1 }))

    expect((await machineLocks({ root: box.root, instance: 'here' }).acquire(gpu)).kind).toBe('busy')
  })
})

describe('a live holder the caller names stale', () => {
  it('is cleared by clearDead, and one it does not name stays', async () => {
    await writeLock(gpuFile(), handRecord({ instance: 'kept' }))
    const locks = machineLocks({ root: box.root, instance: 'here' })
    const stale = (record: { readonly instance: string }): boolean => record.instance === 'old'

    expect(await locks.clearDead(gpu, stale)).toEqual([])
    expect(await locks.holders(gpu)).toHaveLength(1)

    await writeLock(gpuFile(), handRecord({ instance: 'old' }))
    expect((await locks.clearDead(gpu, stale)).map((r) => r.instance)).toEqual(['old'])
    expect(await locks.holders(gpu)).toEqual([])
  })

  it('is cleared from a repo under its gate, and other live locks stay', async () => {
    const repo = repoIdentity(join(box.root, 'checkout'))
    const folder = repoFolder(box.root, repo)
    const old = handRecord({ kind: 'sub', paths: ['src'], resource: undefined, repo, instance: 'old' })
    const kept = handRecord({ kind: 'sub', paths: ['docs'], resource: undefined, repo, instance: 'kept' })
    await writeLock(join(folder, `sub-${String(old['token'])}.json`), old)
    await writeLock(join(folder, `sub-${String(kept['token'])}.json`), kept)
    const locks = machineLocks({ root: box.root, instance: 'here' })

    const cleared = await locks.clearDead({ kind: 'repo', repo }, (record) => record.instance === 'old')

    expect(cleared.map((r) => r.instance)).toEqual(['old'])
    expect((await locks.holders({ kind: 'repo', repo })).map((r) => r.instance)).toEqual(['kept'])
  })
})

describe('dead holders on a repo', () => {
  it('clears a dead repo lock, a dead sub-lock and a dead gate', async () => {
    const repo = repoIdentity(join(box.root, 'checkout'))
    const folder = repoFolder(box.root, repo)
    const dead = { pid: deadPid(), repo }
    const sub = handRecord({ ...dead, kind: 'sub', paths: ['src'], resource: undefined })
    await writeLock(join(folder, 'repo.json'), handRecord({ ...dead, kind: 'repo', resource: undefined }))
    await writeLock(join(folder, `sub-${String(sub['token'])}.json`), sub)
    await writeLock(join(folder, 'gate.json'), handRecord({ ...dead, kind: 'gate', resource: undefined }))

    const got = await machineLocks({ root: box.root, instance: 'here' }).acquire({ kind: 'repo', repo })

    expect(got.kind).toBe('held')
    if (got.kind === 'held') expect(got.cleared).toHaveLength(2)
    expect((await readdir(folder)).sort()).toEqual(['repo.json'])
  })
})

describe('a takeover left by a dead engine', () => {
  it('is displaced one level down, and the lock is taken', async () => {
    await writeLock(gpuFile(), handRecord({ pid: deadPid() }))
    const takeover = handRecord({ kind: 'takeover', of: 'gpu.json', resource: undefined, pid: deadPid() })
    await writeLock(`${gpuFile()}.takeover`, takeover)

    const got = await machineLocks({ root: box.root, instance: 'here' }).acquire(gpu)

    expect(got.kind).toBe('held')
    expect((await readdir(join(box.root, 'resources'))).sort()).toEqual(['gpu.json'])
  })
})
