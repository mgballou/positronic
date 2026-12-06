/**
 * Sub-locks: rows that write disjoint paths of one repo run at once.
 */

import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { LockNameRefused, machineLocks, normalizeSubPath, pathsOverlap } from '../src/index.js'
import { useRoot } from './helpers.js'

const box = useRoot()
const repoOf = (): string => join(box.root, 'checkout')
const sub = (...paths: string[]) => ({ kind: 'sub', repo: repoOf(), paths }) as const

describe('two sub-locks on one repo', () => {
  it('are both held when their paths are disjoint', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })

    expect((await alpha.acquire(sub('packages/locks'))).kind).toBe('held')
    expect((await beta.acquire(sub('packages/records', 'docs'))).kind).toBe('held')
    expect(await alpha.holders({ kind: 'repo', repo: repoOf() })).toHaveLength(2)
  })

  it('take turns when one path holds the other', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const first = await alpha.acquire(sub('packages'))
    if (first.kind !== 'held') throw new Error('never took it')

    const refused = await beta.acquire(sub('packages/locks/src'))
    expect(refused.kind).toBe('busy')
    if (refused.kind === 'busy') expect(refused.holder.instance).toBe('alpha')

    await first.lock.release()
    expect((await beta.acquire(sub('packages/locks/src'))).kind).toBe('held')
  })
})

describe('a repo lock and a sub-lock', () => {
  it('exclude each other', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const part = await alpha.acquire(sub('docs'))
    if (part.kind !== 'held') throw new Error('never took it')

    expect((await beta.acquire({ kind: 'repo', repo: repoOf() })).kind).toBe('busy')
    await part.lock.release()
    const whole = await beta.acquire({ kind: 'repo', repo: repoOf() })
    expect(whole.kind).toBe('held')
    expect((await alpha.acquire(sub('docs'))).kind).toBe('busy')
  })
})

describe('sub-lock paths', () => {
  it('have one spelling', () => {
    expect(normalizeSubPath('./src//a/')).toBe('src/a')
    expect(normalizeSubPath('src/../docs')).toBe('docs')
    expect(normalizeSubPath('./')).toBe('.')
  })

  it('stay inside the repo', () => {
    expect(() => normalizeSubPath('../other')).toThrow(LockNameRefused)
    expect(() => normalizeSubPath('/etc')).toThrow(LockNameRefused)
    expect(() => normalizeSubPath('')).toThrow(LockNameRefused)
  })

  it('overlap only on a whole segment', () => {
    expect(pathsOverlap(['src'], ['src/a'])).toBe(true)
    expect(pathsOverlap(['src'], ['srcs'])).toBe(false)
    expect(pathsOverlap(['.'], ['anything'])).toBe(true)
    expect(pathsOverlap(['a', 'b'], ['c', 'b/x'])).toBe(true)
  })
})
