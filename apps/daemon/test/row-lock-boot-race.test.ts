import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { lockId, runId, taskId } from '../../../packages/deciding/src/index.js'
import type { RunState, Task } from '../../../packages/deciding/src/index.js'
import { machineLocks, systemProbe } from '../../../packages/locks/src/index.js'
import { bootedAt, releaseRowLocks, takeRowLock } from '../src/row-locks.js'

// right after a reboot, several lanes' daemons tick at once and each finds the same claim from the
// earlier boot. Only one of them may end up holding the lock. Removing that claim by "read it, check the token,
// delete it" lets the second daemon's delete land on the fresh claim the first has just taken; the claim must go
// the way a dead holder's does, under the lock's takeover file.
//
// The window between that read and that delete is a few microseconds in one process. The test widens it by
// slowing every removal of the row's lock file, as a busy disk or a descheduled process would, so the race shows
// on every run instead of one in many.

const slowRm = vi.hoisted(() => ({ path: null as string | null, ms: 0 }))

const probe = vi.hoisted(() => ({ stable: false }))

vi.mock('../../../packages/locks/src/holder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../packages/locks/src/holder.js')>()
  return {
    ...actual,
    systemProbe: {
      alive: actual.pidAlive,
      startedAt: actual.processStartedAt,
      get identity() {
        return probe.stable ? () => ({ boot: '00000000-0000-4000-8000-000000000001', pidNamespace: 'pid:[1]', ticks: '42' }) : undefined
      },
    },
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const { setTimeout: wait } = await import('node:timers/promises')
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (slowRm.path !== null && args[0] === slowRm.path) await wait(slowRm.ms)
      return actual.rm(...args)
    },
  }
})

const START = 1_800_000_000_000
const LOCK = 'shared-repo'

let scratch = ''
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'positronic-row-lock-boot-race-')) })
afterEach(async () => {
  slowRm.path = null
  vi.unstubAllEnvs()
  await rm(scratch, { recursive: true, force: true })
})

// `takeRowLock` reads only these fields of the run's state.
const runtimeOf = (run: string) => {
  const seen = { runId: runId(run), locks: [], running: [] } as unknown as RunState
  return { now: () => START, replay: async () => seen, append: async () => undefined }
}
const row = { id: taskId('race-row'), lock: lockId(LOCK) } as unknown as Task

it('keeps a live row lock when a wall clock step makes its boot label look older', async () => {
  vi.stubEnv('HOME', join(scratch, 'home'))
  vi.stubEnv('XDG_STATE_HOME', join(scratch, 'state'))
  probe.stable = true
  const first = runtimeOf('first'), second = runtimeOf('second')
  const now = Date.now()
  const wall = vi.spyOn(Date, 'now')
  try {
    expect(await takeRowLock(first, row)).toEqual({ kind: 'held' })
    wall.mockReturnValue(now + 60 * 60 * 1000)
    expect(await takeRowLock(second, row)).toEqual({ kind: 'elsewhere' })
  } finally {
    wall.mockRestore()
    probe.stable = false
    await releaseRowLocks(second)
    await releaseRowLocks(first)
  }
})

it('clears an earlier boot\'s claim under its takeover lock, so two daemons that find it never both take the lock', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const state = join(scratch, 'state')
  // `takeRowLock` finds the locks folder through `defaultLocksRoot` on these.
  vi.stubEnv('HOME', join(scratch, 'home'))
  vi.stubEnv('XDG_STATE_HOME', state)
  const locksRoot = join(state, 'positronic', 'machine', 'locks')
  const lockFile = join(locksRoot, 'resources', `row-${LOCK}.json`)
  const target = { kind: 'resource', resource: `row-${LOCK}` } as const
  const outcomes: string[] = []
  try {
    // Each trial: a claim stamped with a boot a day ago whose pid and start name this live process, so only its
    // boot makes it stale. Then two daemons' takes on it, the second a few ms behind the first.
    for (let trial = 0; trial < 8; trial += 1) {
      const stale = await machineLocks({ instance: `run-a/a-row#boot=${bootedAt() - 24 * 60 * 60 * 1000}`, root: locksRoot, probe: systemProbe })
        .acquire(target)
      expect(stale.kind).toBe('held')
      slowRm.path = lockFile
      slowRm.ms = 40
      const x = runtimeOf('run-x')
      const y = runtimeOf('run-y')
      const [gotX, gotY] = await Promise.all([
        takeRowLock(x, row),
        sleep(2 + trial * 3).then(() => takeRowLock(y, row)),
      ])
      outcomes.push(`${gotX.kind}/${gotY.kind}`)
      slowRm.path = null
      await releaseRowLocks(x)
      await releaseRowLocks(y)
      await rm(lockFile, { force: true })
    }
  } finally {
    stderr.mockRestore()
  }
  // Exactly one daemon holds the lock each time; `held/held` is two rows running on one lock.
  expect(outcomes.filter((outcome) => outcome !== 'held/elsewhere' && outcome !== 'elsewhere/held')).toEqual([])
})
