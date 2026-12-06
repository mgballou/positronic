import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { machineLocks, repoIdentity } from '../src/index.js'
import { REPO_FILE, repoFolder } from '../src/layout.js'
import { deadPid, handRecord, useRoot, writeLock } from './helpers.js'

const box = useRoot()
const repoOf = (): string => repoIdentity(join(box.root, 'checkout'))

describe('machineLocks options and sub-lock targets', () => {
  it('requires a nonempty instance name', () => {
    expect(() => machineLocks({ root: box.root, instance: '' })).toThrow('machineLocks: an instance name is required')
  })

  it('stores sub-lock paths normalized, unique and sorted', async () => {
    const repo = repoOf()
    const locks = machineLocks({ root: box.root, instance: 'here' })

    const result = await locks.acquire({ kind: 'sub', repo, paths: ['src//z/', './docs', 'src/z', 'a/../docs'] })

    expect(result.kind).toBe('held')
    const record = (await locks.holders({ kind: 'repo', repo }))[0]
    expect(record).toMatchObject({ kind: 'sub', paths: ['docs', 'src/z'] })
  })
})

describe('machineLocks repo operations', () => {
  it('clears dead repo holders directly', async () => {
    const repo = repoOf()
    const folder = repoFolder(box.root, repo)
    const dead = handRecord({ kind: 'repo', repo, pid: deadPid(), resource: undefined })
    await writeLock(join(folder, REPO_FILE), dead)
    const locks = machineLocks({ root: box.root, instance: 'here' })

    const cleared = await locks.clearDead({ kind: 'repo', repo })

    expect(cleared.map((record) => record.token)).toEqual([dead['token']])
    expect(await locks.holders({ kind: 'repo', repo })).toEqual([])
  })

  it('waits while a conflicting holder is live, then acquires after release', async () => {
    const repo = repoOf()
    const holder = machineLocks({ root: box.root, instance: 'holder' })
    const waiter = machineLocks({ root: box.root, instance: 'waiter' })
    const first = await holder.acquire({ kind: 'sub', repo, paths: ['src'] })
    if (first.kind !== 'held') throw new Error('first lock was not held')

    const waiting = waiter.acquire({ kind: 'sub', repo, paths: ['src/deep'] }, { wait: 250, poll: 2 })
    setTimeout(() => void first.lock.release(), 10)
    const result = await waiting

    expect(result.kind).toBe('held')
  })
})
