/**
 * Only the holder releases the lock, and every lock says who holds it.
 */

import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { LOCK_FORMAT, machineLocks } from '../src/index.js'
import { useRoot } from './helpers.js'

const box = useRoot()
const gpu = { kind: 'resource', resource: 'gpu' } as const

describe('the record a take writes', () => {
  it('writes the holder fields and the probed process identity', async () => {
    const identity = { boot: '00000000-0000-4000-8000-000000000001', pidNamespace: 'pid:[1]', ticks: '42' }
    const probe = { alive: () => true, startedAt: () => null, identity: () => identity }
    const got = await machineLocks({ root: box.root, instance: 'day-job', now: () => 1_000, probe }).acquire(gpu)
    if (got.kind !== 'held') throw new Error('never took it')
    const written: unknown = JSON.parse(await readFile(got.lock.path, 'utf8'))

    expect(written).toEqual({
      kind: 'resource',
      resource: 'gpu',
      format: LOCK_FORMAT,
      token: got.lock.token,
      pid: process.pid,
      started: expect.any(Number) as number,
      identity,
      instance: 'day-job',
      acquired: 1_000,
      heartbeat: 1_000,
    })
  })

  it('draws a new token for every take', async () => {
    const locks = machineLocks({ root: box.root, instance: 'here' })
    const first = await locks.acquire(gpu)
    if (first.kind !== 'held') throw new Error('never took it')
    await first.lock.release()
    const second = await locks.acquire(gpu)
    if (second.kind !== 'held') throw new Error('never took it again')

    expect(second.lock.token).not.toBe(first.lock.token)
  })
})

describe('releasing', () => {
  it('is refused to anyone without the token', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const got = await alpha.acquire(gpu)
    if (got.kind !== 'held') throw new Error('never took it')

    expect(await beta.release(got.lock.path, crypto.randomUUID())).toBe('held-by-another')
    expect(await beta.holders(gpu)).toHaveLength(1)
    expect(await got.lock.release()).toBe('released')
  })

  /** A `finally` that runs twice must not remove the next holder's lock. */
  it('a second time leaves the next holder alone', async () => {
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const first = await alpha.acquire(gpu)
    if (first.kind !== 'held') throw new Error('never took it')
    await first.lock.release()
    const second = await beta.acquire(gpu)

    expect(await first.lock.release()).toBe('held-by-another')
    expect(second.kind).toBe('held')
    expect(await beta.holders(gpu)).toHaveLength(1)
  })

  it('answers absent when nothing is there', async () => {
    const locks = machineLocks({ root: box.root, instance: 'here' })
    const got = await locks.acquire(gpu)
    if (got.kind !== 'held') throw new Error('never took it')
    await got.lock.release()

    expect(await got.lock.release()).toBe('absent')
  })
})

describe('the heartbeat', () => {
  it('moves forward for the holder and nobody else', async () => {
    let clock = 1_000
    const locks = machineLocks({ root: box.root, instance: 'here', now: () => clock })
    const got = await locks.acquire(gpu)
    if (got.kind !== 'held') throw new Error('never took it')
    clock = 5_000

    expect(await got.lock.heartbeat()).toBe(true)
    expect(await locks.heartbeat(got.lock.path, crypto.randomUUID())).toBe(false)
    const [held] = await locks.holders(gpu)
    expect(held?.heartbeat).toBe(5_000)
    expect(held?.acquired).toBe(1_000)
    expect(held?.token).toBe(got.lock.token)
  })

  it('answers false once the lock is gone', async () => {
    const got = await machineLocks({ root: box.root, instance: 'here' }).acquire(gpu)
    if (got.kind !== 'held') throw new Error('never took it')
    await got.lock.release()

    expect(await got.lock.heartbeat()).toBe(false)
  })
})
