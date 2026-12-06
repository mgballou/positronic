import { describe, expect, it } from 'vitest'
import { runWithDiskGate } from '../apps/cli/src/machine-guards.js'

describe('FM-MC-03: low disk holds new rows without stopping the run', () => {
  it('holds rows below 1 GiB free and admits them when space recovers', async () => {
    let freeBytes = 2n * 1024n ** 3n
    const started: string[] = []
    const measure = async () => freeBytes
    const startRow = (row: string) => {
      started.push(row)
      return row
    }

    expect(await runWithDiskGate('film', measure, () => startRow('first'))).toEqual({
      kind: 'started',
      value: 'first',
    })

    freeBytes = 1024n ** 3n - 1n
    expect(await runWithDiskGate('film', measure, () => startRow('held'))).toEqual({
      kind: 'held',
      why: 'disk-low',
      freeBytes,
      requiredBytes: 1024n ** 3n,
    })

    freeBytes = 1024n ** 3n
    expect(await runWithDiskGate('film', measure, () => startRow('retried'))).toEqual({
      kind: 'started',
      value: 'retried',
    })
    expect(started).toEqual(['first', 'retried'])
  })
})
