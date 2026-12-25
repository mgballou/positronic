import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { LockNameRefused, defaultLocksRoot, elapsedSeconds, machineLocks, modelServerLocksRoot } from '../src/index.js'
import { useRoot } from './helpers.js'

const box = useRoot()

describe('the lock folder', () => {
  it('lets two machines with shared state independently claim their local server', async () => {
    const target = { kind: 'resource', resource: 'ollama-127.0.0.1-11434' } as const
    const root = modelServerLocksRoot(box.root, 'machine-a')
    const first = machineLocks({ instance: 'first', root })
    const sameMachine = machineLocks({ instance: 'second', root })
    const otherMachine = machineLocks({ instance: 'third', root: modelServerLocksRoot(box.root, 'machine-b') })
    expect(await first.acquire(target)).toMatchObject({ kind: 'held' })
    expect(await sameMachine.acquire(target)).toMatchObject({ kind: 'busy' })
    expect(await otherMachine.acquire(target)).toMatchObject({ kind: 'held' })
  })

  it('sits under XDG_STATE_HOME', () => {
    expect(defaultLocksRoot({ XDG_STATE_HOME: '/state' }, '/home/a')).toBe(
      '/state/positronic/machine/locks',
    )
  })

  it('falls back to ~/.local/state when it is unset or relative', () => {
    const fallback = '/home/a/.local/state/positronic/machine/locks'
    expect(defaultLocksRoot({}, '/home/a')).toBe(fallback)
    expect(defaultLocksRoot({ XDG_STATE_HOME: 'state' }, '/home/a')).toBe(fallback)
  })
})

describe('naming a repo', () => {
  it('by a symlink reaches the same lock', async () => {
    const repo = join(box.root, 'checkout')
    const link = join(box.root, 'via-link')
    await mkdir(repo)
    await symlink(repo, link)
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })

    expect((await alpha.acquire({ kind: 'repo', repo })).kind).toBe('held')
    expect((await beta.acquire({ kind: 'repo', repo: link })).kind).toBe('busy')
  })
})

describe('naming a resource', () => {
  it('refuses a name that is not a plain file name', async () => {
    const locks = machineLocks({ root: box.root, instance: 'here' })

    await expect(locks.acquire({ kind: 'resource', resource: '../escape' })).rejects.toBeInstanceOf(
      LockNameRefused,
    )
  })
})

describe('reading ps etime', () => {
  it('reads every POSIX form', () => {
    expect(elapsedSeconds('05:07')).toBe(307)
    expect(elapsedSeconds('01:05:07')).toBe(3_907)
    expect(elapsedSeconds('2-01:05:07')).toBe(176_707)
    expect(elapsedSeconds('soon')).toBeNull()
  })
})
