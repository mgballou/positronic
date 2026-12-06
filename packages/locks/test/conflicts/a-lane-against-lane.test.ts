/**
 * Conflict row A: lane against lane. One claim per lane, held by process id
 * and start time (proposal 007, row A). The claim is
 * a machine-wide resource lock named for the lane.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { machineLocks } from '../../src/index.js'
import { deadPid, handRecord, ownStarted, useRoot, writeLock } from '../helpers.js'

const box = useRoot()
const HOUR = 60 * 60 * 1000
const noon = { kind: 'resource', resource: 'lane-noon' } as const
const noonFile = (): string => join(box.root, 'resources', 'lane-noon.json')
const noonRecord = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  handRecord({ resource: 'lane-noon', ...over })

describe('A: one claim per lane', () => {
  it('refuses a second run of the noon lane while the first holds its claim', async () => {
    const first = await machineLocks({ root: box.root, instance: 'alpha' }).acquire(noon)
    if (first.kind !== 'held') throw new Error('alpha never took the claim')

    const second = await machineLocks({ root: box.root, instance: 'beta' }).acquire(noon)

    expect(second.kind).toBe('busy')
    if (second.kind === 'busy') expect(second.holder.token).toBe(first.lock.token)
  })

  it('lets a different lane claim beside it', async () => {
    const locks = machineLocks({ root: box.root, instance: 'alpha' })
    await locks.acquire(noon)

    const night = await locks.acquire({ kind: 'resource', resource: 'lane-night' })

    expect(night.kind).toBe('held')
  })

  it('does not refuse the lane for a reused pid that started at another time', async () => {
    await writeLock(noonFile(), noonRecord({ started: ownStarted() - HOUR }))
    const probe = { alive: () => true, startedAt: () => ownStarted() }

    const got = await machineLocks({ root: box.root, instance: 'beta', probe }).acquire(noon)

    expect(got.kind).toBe('held')
  })

  it('treats a claim whose process is gone, as after a reboot, as dead', async () => {
    await writeLock(noonFile(), noonRecord({ pid: deadPid() }))

    const got = await machineLocks({ root: box.root, instance: 'beta' }).acquire(noon)

    expect(got.kind).toBe('held')
  })

  it('lets exactly one of eight successors racing for a dead claim take it', async () => {
    await writeLock(noonFile(), noonRecord({ pid: deadPid() }))

    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      machineLocks({ root: box.root, instance: `s${i}` }).acquire(noon)))

    const held = results.flatMap((result) => result.kind === 'held' ? [result] : [])
    expect(held).toHaveLength(1)
    expect(results.filter((result) => result.kind === 'busy')).toHaveLength(7)
    const onDisk = JSON.parse(await readFile(noonFile(), 'utf8')) as { token: string }
    expect(onDisk.token).toBe(held[0]!.lock.token)
    expect((await readdir(join(box.root, 'resources'))).filter((name) => name.includes('.takeover'))).toEqual([])
  })
})

// A: the next lane stops a run that did not end. The lane-end half is proven
// through the real weekly scheduler entry in
// apps/daemon/test/conflicts/a-lane-against-lane.test.ts. The boot half of core
// A lane's boot that stops another lane's run and waits for its
// claim, is proven through `positronic schedule run` in
// apps/daemon/test/admission.test.ts.
