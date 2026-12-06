import { statfs } from 'node:fs/promises'

export const MIN_FREE_DISK_BYTES = 1024n ** 3n

export type DiskGateResult<T> =
  | { readonly kind: 'started'; readonly value: T }
  | {
      readonly kind: 'held'
      readonly why: 'disk-low'
      readonly freeBytes: bigint
      readonly requiredBytes: bigint
    }

export type FreeDiskReader = (path: string) => Promise<bigint>

export const freeDiskBytes: FreeDiskReader = async (path) => {
  const filesystem = await statfs(path, { bigint: true })
  return filesystem.bavail * filesystem.bsize
}

/** Check headroom immediately before starting a row that can write a large output. */
export async function runWithDiskGate<T>(
  path: string,
  measure: FreeDiskReader,
  start: () => T | Promise<T>,
  requiredBytes = MIN_FREE_DISK_BYTES,
): Promise<DiskGateResult<T>> {
  const freeBytes = await measure(path)
  if (freeBytes < requiredBytes) {
    return { kind: 'held', why: 'disk-low', freeBytes, requiredBytes }
  }
  return { kind: 'started', value: await start() }
}
