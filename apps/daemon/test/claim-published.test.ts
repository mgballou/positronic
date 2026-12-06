/**
 * a claim is never observably empty, because it is published rather than written. The lane
 * lock is drafted whole beside its path and hard-linked into place, so while one daemon is paused just
 * before its link, the lock path is either missing or another holder's whole record. The second test
 * pauses a daemon earlier, after it opens the file its claim's bytes go into and before it writes them,
 * a gate that holds however the claim is written.
 */

import * as fs from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { expect, it, vi } from 'vitest'

import { machineLocks, parseLock } from '../../../packages/locks/src/index.js'
import { useRoot } from '../../../packages/locks/test/helpers.js'
import { claimRun, runClaimResource } from '../src/claim.js'

/** A pause a test arms once: the first matching file call waits in it until the test opens it. */
const gates = vi.hoisted(() => {
  const make = () => {
    let open = (): void => undefined
    let reach = (): void => undefined
    return {
      armed: false,
      target: '',
      opened: new Promise<void>((resolve) => { open = resolve }),
      reached: new Promise<void>((resolve) => { reach = resolve }),
      open: () => { open() },
      reach: () => { reach() },
    }
  }
  return { link: make(), write: make() }
})
/** Holds the first link onto a daemon lane lock. */
const gate = gates.link
/** Holds the first daemon lane file opened for writing, a draft or the claim itself, before a byte is written. */
const writeGate = gates.write

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      const target = String(args[1])
      if (gates.link.armed && /\/daemon-lane-[0-9a-f]+\.json$/.test(target)) {
        gates.link.armed = false
        gates.link.target = target
        gates.link.reach()
        await gates.link.opened
      }
      return actual.link(...args)
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const path = String(args[0])
      if (gates.write.armed && args[1] === 'wx' && /(^|\/)\.?daemon-lane-[0-9a-f]+\.json[^/]*$/.test(path)) {
        gates.write.armed = false
        gates.write.target = path
        gates.write.reach()
        await gates.write.opened
      }
      return handle
    },
  }
})

const box = useRoot()

const reachedWithin = (reached: Promise<void>, what: string): Promise<unknown> => Promise.race([
  reached,
  new Promise((_, reject) => setTimeout(() => { reject(new Error(what)) }, 10_000)),
])

/** What a reader finds at `path` now: nothing, or a lock record that parses whole. Never empty bytes. */
const readWhole = async (path: string): Promise<string | null> => {
  let raw: string
  try {
    raw = await fs.readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  expect(raw).not.toBe('')
  return parseLock(path, raw).token
}

it('never shows an empty lane claim while two daemons race for one lane', async () => {
  const locks = () => machineLocks({ instance: 'nova', root: box.root })
  gate.armed = true
  const first = claimRun(locks(), 'nova', 'night', 'night-a')
  await reachedWithin(gate.reached, 'the lane claim was never linked into place')

  const lanePath = gate.target
  const resources = dirname(lanePath)
  expect(await readWhole(lanePath)).toBeNull()
  const drafts = (await fs.readdir(resources)).filter((name) => name.endsWith('.tmp'))
  expect(drafts).toHaveLength(1)
  expect(await readWhole(join(resources, drafts[0]!))).toEqual(expect.any(String))

  let secondDone = false
  const second = claimRun(locks(), 'nova', 'night', 'night-b').finally(() => { secondDone = true })
  const seen = new Set<string | null>()
  while (!secondDone) {
    seen.add(await readWhole(lanePath))
    await new Promise((resolve) => setImmediate(resolve))
  }
  seen.add(await readWhole(lanePath))
  expect([...seen].filter((token) => token !== null)).toHaveLength(1)

  gate.open()
  const settled = await Promise.allSettled([first, second])
  const fulfilled = settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  const rejected = settled.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : [])
  try {
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toBeInstanceOf(Error)
    expect((rejected[0] as Error).message).toMatch(/^Lane night is held by nova/)

    const names = await fs.readdir(resources)
    expect(names.filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(names.filter((name) => name.startsWith('daemon-lane-'))).toEqual([lanePath.slice(resources.length + 1)])
    expect(names.filter((name) => name.startsWith('daemon-run-'))).toEqual([`${runClaimResource('nova', 'night-b')}.json`])
    expect(await readWhole(lanePath)).toBe(fulfilled[0]!.lane.token)
  } finally {
    for (const claims of fulfilled) await claims.release()
  }
})

it('lets a second daemon take a lane whose first claimant has not written its claim yet, and only one wins', async () => {
  const locks = () => machineLocks({ instance: 'nova', root: box.root })
  writeGate.armed = true
  const first = claimRun(locks(), 'nova', 'night', 'night-a')
  await reachedWithin(writeGate.reached, 'no daemon lane file was opened for writing')

  // The first daemon has opened the file its claim goes into and written nothing. Core's `wx` write had opened
  // the claim itself, so the second daemon found it empty. Published by hard link, the open file is a draft.
  const named = /^\.?(daemon-lane-[0-9a-f]+\.json)/.exec(basename(writeGate.target))
  if (named === null) throw new Error(`not a lane file: ${writeGate.target}`)
  const lanePath = join(dirname(writeGate.target), named[1]!)
  expect(await readWhole(lanePath)).toBeNull()

  const second = await claimRun(locks(), 'nova', 'night', 'night-b')
  try {
    expect(await readWhole(lanePath)).toBe(second.lane.token)
    writeGate.open()
    await expect(first).rejects.toThrow(/^Lane night is held by nova \(pid \d+\)$/)
    expect(await readWhole(lanePath)).toBe(second.lane.token)
    expect((await fs.readdir(dirname(lanePath))).filter((name) => name.endsWith('.tmp'))).toEqual([])
  } finally {
    writeGate.open()
    await second.release()
  }
})
