import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { clearStaleFence, fencePath, ownHolder, raiseFence, readFence } from '../src/cutover-marker.js'
import type { FenceRecord } from '../src/cutover-marker.js'

const removal = vi.hoisted(() => ({ before: undefined as ((path: string) => Promise<void>) | undefined }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await removal.before?.(String(args[0]))
      return actual.rm(...args)
    },
  }
})

test('two adoptions racing over a stale fence leave one live fence, held by the one that raised it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-fence-race-'))
  try {
    const fence = (release: string, holder: NonNullable<FenceRecord['holder']>): FenceRecord => ({ instance: 'nova', release, source: {}, holder })
    // A process that has already exited: its fence is stale.
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    expect(await raiseFence('nova', {}, home, fence('killed', { pid: gone, started: 0 }))).toBe(true)

    const adopt = async (release: string): Promise<boolean> => {
      await clearStaleFence('nova', {}, home)
      return raiseFence('nova', {}, home, fence(release, ownHolder()))
    }
    // Hold the first adoption between judging the fence stale and removing it, and let a second one run.
    let second: Promise<boolean> | undefined
    removal.before = async path => {
      if (path !== fencePath('nova', {}, home)) return
      removal.before = undefined
      second = adopt('second')
      await Promise.race([second, sleep(1000)])
    }
    const first = await adopt('first')
    expect(second).toBeDefined()
    const raised = [first, await second!]

    expect(raised.filter(Boolean)).toHaveLength(1)
    expect((await readFence('nova', {}, home))?.release).toBe(raised[0] ? 'first' : 'second')
  } finally {
    removal.before = undefined
    await rm(home, { recursive: true, force: true })
  }
})
