import { describe, expect, it } from 'vitest'
import { MIN_FREE_DISK_BYTES, runWithDiskGate } from '../../apps/cli/src/machine-guards.js'

describe('FM-MC-03: a large output does not fill the disk', () => {
  it('holds the output below 1 GiB free and starts it at the threshold', async () => {
    expect(MIN_FREE_DISK_BYTES).toBe(1024n ** 3n)

    let freeBytes = MIN_FREE_DISK_BYTES - 1n
    const writes: string[] = []
    const measure = async () => freeBytes
    const writeLargeOutput = () => {
      writes.push('film.mp4')
      return 'film.mp4'
    }

    expect(await runWithDiskGate('film', measure, writeLargeOutput)).toEqual({
      kind: 'held',
      why: 'disk-low',
      freeBytes,
      requiredBytes: MIN_FREE_DISK_BYTES,
    })
    expect(writes).toEqual([])

    freeBytes = MIN_FREE_DISK_BYTES
    expect(await runWithDiskGate('film', measure, writeLargeOutput)).toEqual({
      kind: 'started',
      value: 'film.mp4',
    })
    expect(writes).toEqual(['film.mp4'])
  })
})
