/**
 * Conflict row M: two rows on one repo. A repo lock, or a sub-lock with
 * disjoint paths, held machine-wide with holder tokens (proposal 007, row M;
 * ADR 0018).
 */

import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { machineLocks } from '../../src/index.js'
import { useRoot } from '../helpers.js'

const box = useRoot()
const repoOf = (): string => join(box.root, 'checkout')
const whole = () => ({ kind: 'repo', repo: repoOf() }) as const
const sub = (...paths: string[]) => ({ kind: 'sub', repo: repoOf(), paths }) as const

describe('M: a repo lock takes the whole repo', () => {
  it('refuses a second repo lock from another instance', async () => {
    const first = await machineLocks({ root: box.root, instance: 'alpha' }).acquire(whole())
    expect(first.kind).toBe('held')

    const second = await machineLocks({ root: box.root, instance: 'beta' }).acquire(whole())

    expect(second.kind).toBe('busy')
    if (second.kind === 'busy') expect(second.holder.instance).toBe('alpha')
  })

  it('refuses a sub-lock while the repo is held, and a repo lock while a sub-lock is', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const repo = await alpha.acquire(whole())
    if (repo.kind !== 'held') throw new Error('never took the repo')
    expect((await beta.acquire(sub('docs'))).kind).toBe('busy')

    await repo.lock.release()
    expect((await alpha.acquire(sub('docs'))).kind).toBe('held')
    expect((await beta.acquire(whole())).kind).toBe('busy')
  })

  it('names one repo whatever route reaches the checkout', async () => {
    await mkdir(repoOf())
    const link = join(box.root, 'link')
    await symlink(repoOf(), link)
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    await alpha.acquire({ kind: 'repo', repo: repoOf() })

    const viaLink = await machineLocks({ root: box.root, instance: 'beta' }).acquire({
      kind: 'repo',
      repo: link,
    })

    expect(viaLink.kind).toBe('busy')
  })
})

describe('M: rows that run at once list disjoint paths', () => {
  it('holds two sub-locks on disjoint paths at once', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })

    expect((await alpha.acquire(sub('packages/locks'))).kind).toBe('held')
    expect((await beta.acquire(sub('packages/records'))).kind).toBe('held')
  })

  it('refuses a sub-lock whose path overlaps a held one', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    await alpha.acquire(sub('packages'))

    expect((await beta.acquire(sub('packages/locks/src/files.ts'))).kind).toBe('busy')
    expect((await beta.acquire(sub('./packages/'))).kind).toBe('busy')
  })
})

describe('M: only the holder releases', () => {
  it('leaves the lock in place when another engine releases without its token', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const held = await alpha.acquire(whole())
    if (held.kind !== 'held') throw new Error('never took the repo')

    expect(await beta.release(held.lock.path, crypto.randomUUID())).toBe('held-by-another')

    expect((await beta.acquire(whole())).kind).toBe('busy')
  })
})
