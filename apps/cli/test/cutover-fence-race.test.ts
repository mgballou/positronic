import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { adopt } from '../src/adopt.js'
import { clearStaleFence, fencePath, ownHolder, raiseFence, readFence } from '../src/cutover-marker.js'
import type { FenceRecord } from '../src/cutover-marker.js'

const removal = vi.hoisted(() => ({ before: undefined as ((path: string) => Promise<void>) | undefined }))
/** Hooks on the record files the fence lives in, so a test can stop one adoption at a named point. */
const records = vi.hoisted(() => ({
  created: undefined as ((path: string) => Promise<void>) | undefined,
  read: undefined as ((path: string) => Promise<void>) | undefined,
}))

vi.mock('@positronic/runtime', async importOriginal => {
  const actual = await importOriginal<typeof import('@positronic/runtime')>()
  return {
    ...actual,
    createFile: async (...args: Parameters<typeof actual.createFile>) => {
      const made = await actual.createFile(...args)
      if (made) await records.created?.(String(args[0]))
      return made
    },
    readText: async (...args: Parameters<typeof actual.readText>) => {
      await records.read?.(String(args[0]))
      return actual.readText(...args)
    },
  }
})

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

const fixture = fileURLToPath(new URL('./fixtures/adopt', import.meta.url))
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)

test('a second adoption holding the cleanup mutex does not fail the adoption that raised the fence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-fence-drain-'))
  const home = join(root, 'home')
  const folder = join(root, 'instance')
  const env = { HOME: home, XDG_STATE_HOME: join(home, 'state') }
  const fence = fencePath('sample', env, home)
  try {
    await cp(fixture, folder, { recursive: true })
    const options = { home, env, backup: fixture }

    let second: Promise<unknown> | undefined
    let holding!: () => void
    let letGo!: () => void
    const secondHolds = new Promise<void>(resolve => { holding = resolve })
    const secondMayLeave = new Promise<void>(resolve => { letGo = resolve })
    // The first adoption stops the moment its fence exists and starts the second. The second finds the
    // fence, takes the cleanup mutex to judge it, and stops there: its read of the fence, under the mutex,
    // is the event. Only then does the first go on to its drain.
    records.created = async path => {
      if (path !== fence) return
      records.created = undefined
      let reads = 0
      records.read = async readPath => {
        // The first read is the check that finds a fence at all; the second is under the mutex.
        if (readPath !== fence || ++reads < 2) return
        records.read = undefined
        holding()
        await secondMayLeave
      }
      second = adopt(folder, '2.0.0', options)
      second.catch(() => undefined)
      await secondHolds
    }

    const first = await adopt(folder, '1.2.3', options)
    letGo()
    expect(first.adopted).toBe(true)
    await expect(second).rejects.toThrow('another release was adopted concurrently')
    expect(await exists(fence)).toBe(false)
  } finally {
    records.created = undefined
    records.read = undefined
    await rm(root, { recursive: true, force: true })
  }
})
