/**
 * Conflict row L, locks: instance against instance. No lock lives inside one
 * daemon; every instance's engine reads and writes one machine folder, and
 * each lock names the instance that holds it (proposal 007, rows L and B).
 * The names half of row L is in apps/cli.
 */

import { describe, expect, it } from 'vitest'

import { machineLocks } from '../../src/index.js'
import { useRoot } from '../helpers.js'

const box = useRoot()
const planning = { kind: 'resource', resource: 'planning-repo' } as const

describe('L: two instances share one lock folder', () => {
  it('shows the second instance who holds the resource', async () => {
    const first = await machineLocks({ root: box.root, instance: 'nova' }).acquire(planning)
    if (first.kind !== 'held') throw new Error('nova never took it')

    const vega = machineLocks({ root: box.root, instance: 'vega' })
    const refused = await vega.acquire(planning)

    expect(refused.kind).toBe('busy')
    expect((await vega.holders(planning)).map((h) => h.instance)).toEqual(['nova'])
  })

  it('refuses an engine with no instance name, so no lock goes unnamed', () => {
    expect(() => machineLocks({ root: box.root, instance: '' })).toThrow('instance')
  })
})
