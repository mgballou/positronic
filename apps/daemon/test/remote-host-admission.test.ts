import { expect, it } from 'vitest'

import { dollars, duration, instant, taskId } from '../../../packages/deciding/src/index.js'
import type { EventDraft, Task } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { admitStart, placeOnHost } from '../src/admission.js'
import { agentHostMemoryReader } from '../src/windows-memory.js'

const task = (id: string): Task => ({
  id: taskId(id), budget: dollars(10), minutes: duration(30), lock: null,
  brief: 'run on an agent host', agent: { model: 'sonnet-4' },
})

const log = (): EventLog & { readonly drafts: EventDraft[] } => {
  const drafts: EventDraft[] = []
  return {
    drafts,
    async events() { return [] },
    async append(draft) {
      drafts.push(draft)
      return { ...draft, id: `event-${drafts.length}` as never }
    },
    async replay(state) { return state },
  }
}

const pool = { pool: 'codex', concurrency: 2, reading: { kind: 'not-required' as const }, ceilingPct: 100 }
const common = {
  family: 'sonnet', poolAdmissions: [pool], active: [], familyLimit: 2,
  now: instant(10_000), causedBy: null,
}
const host = (name: string, freeGB: number, reserveGB: number, readAt = instant(10_000)) => ({
  host: name, ownerReserveGB: reserveGB, reading: { kind: 'reading' as const, freeGB, readAt },
})

it('chooses the host with the most live memory above its owner reserve', () => {
  expect(placeOnHost({ hosts: [host('build-mac', 12, 8), host('linux-box', 20, 10)] }, instant(10_000)))
    .toEqual({ kind: 'placed', host: 'linux-box' })
})

it('requires free memory to be strictly above the owner reserve', () => {
  expect(placeOnHost({ hosts: [host('at-reserve', 8, 8), host('below-reserve', 7.9, 8)] }, instant(10_000)))
    .toEqual({ kind: 'unavailable' })
})

it('honors a row host pin and does not fall back when that host is unavailable', async () => {
  const readings = [host('build-mac', 12, 8), host('linux-box', 20, 10)]
  const logFile = log()
  expect(await admitStart({
    ...common, task: task('pinned'), hostPlacement: { hosts: readings, pinnedHost: 'build-mac' },
  }, logFile)).toEqual({ kind: 'admitted', host: 'build-mac' })

  const noRoom = log()
  expect(await admitStart({
    ...common, task: task('pinned-no-room'),
    hostPlacement: { hosts: [host('build-mac', 8, 8), host('linux-box', 20, 10)], pinnedHost: 'build-mac' },
  }, noRoom)).toEqual({ kind: 'refused', why: 'pinned-host-unavailable' })
})

it('does not count stale or unavailable host readings as free memory', async () => {
  expect(placeOnHost({ hosts: [host('stale', 64, 8, instant(0))] }, instant(60_000)))
    .toEqual({ kind: 'unavailable' })
  expect(placeOnHost({ hosts: [{ host: 'offline', ownerReserveGB: 8, reading: { kind: 'unavailable' } }] }, instant(10_000)))
    .toEqual({ kind: 'unavailable' })
  expect(await admitStart({
    ...common, task: task('stale-host'), now: instant(60_000),
    hostPlacement: { hosts: [host('stale', 64, 8, instant(0))] },
  }, log())).toEqual({ kind: 'refused', why: 'host-memory-unavailable' })
})

it('leaves local-only admission behavior unchanged when no host placement is supplied', async () => {
  expect(await admitStart({ ...common, task: task('local-only') }, log())).toEqual({ kind: 'admitted' })
})

it('samples configured hosts asynchronously, caches fresh readings, and drops a failed or expired reading', async () => {
  let now = 1_000
  let measured = 9
  let fail = false
  const probes: string[] = []
  const read = agentHostMemoryReader(['mac', 'linux'], async (name) => {
    probes.push(name)
    if (fail) throw new Error('host unavailable')
    return measured
  }, 100, () => now)

  expect(read('mac')).toBeNull() // acquisition never blocks admission
  await viDrain()
  expect(read('mac')).toEqual({ freeGB: 9, readAt: 1_000 })
  measured = 12
  now = 1_050
  expect(read('mac')).toEqual({ freeGB: 9, readAt: 1_000 })
  now = 1_100
  expect(read('mac')).toBeNull() // exactly at the age limit, the sample is stale
  fail = true
  await viDrain()
  expect(read('mac')).toBeNull()
  expect(read('unknown')).toBeNull()
  expect(probes).toEqual(['mac', 'mac'])
})

it('ages a delayed host probe from its start time', async () => {
  let now = 1_000
  let resolveProbe: ((freeGB: number) => void) | undefined
  let probes = 0
  const read = agentHostMemoryReader(['mac'], () => {
    probes++
    return new Promise<number>((resolve) => { resolveProbe = resolve })
  }, 100, () => now)

  expect(read('mac')).toBeNull()
  await viDrain()
  now = 1_200
  resolveProbe?.(24)
  await viDrain()
  expect(read('mac')).toBeNull()
  await viDrain()
  expect(probes).toBe(2)
})

it('admits through two sampled hosts and carries the winner in the result', async () => {
  const now = 5_000
  const memory = new Map([['build-mac', 12], ['linux-box', 20]])
  const read = agentHostMemoryReader(['build-mac', 'linux-box'], async (name) => memory.get(name)!, 1_000, () => now)
  expect(read('build-mac')).toBeNull()
  expect(read('linux-box')).toBeNull()
  await viDrain()
  const placements = ['build-mac', 'linux-box'].map((name) => ({
    host: name,
    ownerReserveGB: name === 'build-mac' ? 8 : 10,
    reading: { kind: 'reading' as const, ...read(name)!, readAt: instant(now) },
  }))
  expect(await admitStart({ ...common, task: task('sampled-hosts'), hostPlacement: { hosts: placements } }, log()))
    .toEqual({ kind: 'admitted', host: 'linux-box' })
})

async function viDrain(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}
