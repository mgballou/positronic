import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { activeRuns } from '../src/active-run.js'
import { stateDir } from '../src/control.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { init } from '../src/install.js'
import { upgrade } from '../src/upgrade.js'
import { installFixture } from './install-fixture.js'
import { claimRun } from '../../daemon/src/claim.js'
import { seedFor } from '../../daemon/src/continuation.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import type { ProcessProbe } from '../../../packages/locks/src/index.js'

const alive: ProcessProbe = { alive: () => true, startedAt: () => null }
const dead: ProcessProbe = { alive: () => false, startedAt: () => null }
const identity = { boot: '00000000-0000-4000-8000-000000000001', pidNamespace: 'pid:[1]', ticks: '42' }
const reused: ProcessProbe = { ...alive, identity: () => ({ ...identity, ticks: '43' }) }

const scratch: string[] = []
afterEach(async () => { for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true }) })

async function machine() {
  const root = await mkdtemp(join(tmpdir(), 'positronic-active-run-'))
  scratch.push(root)
  const locks = machineLocks({ instance: 'nova', root: join(root, 'locks'), probe: { ...alive, identity: () => identity } })
  const state = join(root, 'state', 'nova')
  await mkdir(join(state, 'runs', 'night-1'), { recursive: true })
  return { locks, state, root }
}

describe('which runs an upgrade has to wait for', () => {
  it('names a run whose claim a live daemon holds, and nothing once the claim is released', async () => {
    const { locks, state } = await machine()
    const claims = await claimRun(locks, 'nova', 'night', 'night-1')
    expect(await activeRuns('nova', state, locks, alive)).toEqual([{ run: 'night-1', pid: process.pid }])
    await claims.release()
    expect(await activeRuns('nova', state, locks, alive)).toEqual([])
  })

  it('ignores a run whose daemon died or whose pid belongs to another process now, so a crash never blocks an upgrade for good', async () => {
    const { locks, state } = await machine()
    await claimRun(locks, 'nova', 'night', 'night-1')
    expect(await activeRuns('nova', state, locks, dead)).toEqual([])
    expect(await activeRuns('nova', state, locks, reused)).toEqual([])
  })

  it('does not count a run whose log says it ended, even while its daemon still holds the claim', async () => {
    const { locks, state } = await machine()
    await claimRun(locks, 'nova', 'night', 'night-1') // the development daemon keeps polling, and keeps its claim, after the run ends
    const log = join(state, 'runs', 'night-1', 'log.jsonl')
    await writeFile(log, '{"kind":"run.claimed","runId":"night-1"}\n{"kind":"run.started"}\n')
    expect(await activeRuns('nova', state, locks, alive)).toEqual([{ run: 'night-1', pid: process.pid }])
    await appendFile(log, '{"kind":"run.ended","outcome":"finished"}\n')
    expect(await activeRuns('nova', state, locks, alive)).toEqual([])
    await appendFile(log, '{"kind":"run.claimed","runId":"night-1"}\n') // a continuation claims the same run again
    expect(await activeRuns('nova', state, locks, alive)).toEqual([{ run: 'night-1', pid: process.pid }])
  })

  it('does not count the weekly scheduler\'s own long-lived claims, which have no run folder', async () => {
    const { locks, state, root } = await machine()
    // What `positronic schedule run` takes and keeps while its service is up.
    await claimRun(locks, 'weekly-scheduler', 'machine', 'nova-daily')
    await claimRun(locks, 'nova', 'daily', 'weekly-controller-daily')
    expect(await activeRuns('nova', join(root, 'state', 'nova-empty'), locks, alive)).toEqual([])
    expect(await activeRuns('nova', state, locks, alive)).toEqual([]) // the one run folder has no claim
  })

  it('does not wait for another instance\'s run, and a state folder with no runs is quiet', async () => {
    const { locks, state, root } = await machine()
    const other = machineLocks({ instance: 'vega', root: join(root, 'locks') })
    await claimRun(other, 'vega', 'night', 'night-1')
    expect(await activeRuns('nova', state, locks, alive)).toEqual([])
    expect(await activeRuns('nova', join(root, 'never-ran'), locks, alive)).toEqual([])
  })

  it('a preview with an unreadable runs folder succeeds', async () => {
    const fixture = await installFixture()
    try {
      await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
      const config = await readConfig(fixture.folder)
      const runs = join(stateDir(config.name, {}, fixture.home), 'runs')
      await mkdir(runs, { recursive: true })
      await chmod(runs, 0o000)
      try {
        const preview = await upgrade(fixture.folder, fixture.home, {}, false, fixture.pkg, fixture.run)
        expect(preview.code).toBe(0)
        expect(preview.stdout).toContain('Preview')
      } finally {
        await chmod(runs, 0o700)
      }
    } finally {
      await fixture.close()
    }
  })
})

it.each([undefined, 95])('repairs an old placeholder with a Claude pool ceiling of %s', async poolCeiling => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    config.seeds = { rate: 4, ceiling: 1 }
    delete config.seedCeilingVersion
    if (poolCeiling !== undefined) config.pools = { claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: poolCeiling } } }
    await writeConfig(config)
    const correction = `seeds.ceiling: 1% → ${poolCeiling ?? 85}%`

    const preview = await upgrade(fixture.folder, fixture.home, {}, false, fixture.pkg, fixture.run)
    expect(preview.stdout).toContain(correction)
    expect((await readConfig(fixture.folder)).seeds).toEqual({ rate: 4, ceiling: 1 })
    const applied = await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)
    expect(applied.stdout).toContain(correction)
    expect((await readConfig(fixture.folder)).seeds).toEqual({ rate: 4, ceiling: poolCeiling ?? 85 })
    const next = await upgrade(fixture.folder, fixture.home, {}, false, fixture.pkg, fixture.run)
    expect(next.stdout).not.toContain('seeds.ceiling')
  } finally {
    await fixture.close()
  }
})

it('honors a deliberate 1% seed from a fresh install before and after upgrade', async () => {
  const fixture = await installFixture()
  try {
    const installed = await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    expect(installed.code, installed.stdout + installed.stderr).toBe(0)
    const config = await readConfig(fixture.folder)
    expect(config.pools).toBeUndefined()
    config.seeds.ceiling = 1
    await writeConfig(config)

    const preview = await upgrade(fixture.folder, fixture.home, {}, false, fixture.pkg, fixture.run)
    expect(preview.stdout).not.toContain('seeds.ceiling')
    const applied = await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)
    expect(applied.code).toBe(0)
    expect(applied.stdout).not.toContain('seeds.ceiling')
    const upgraded = await readConfig(fixture.folder)
    expect(upgraded.seeds.ceiling).toBe(1)
    expect(seedFor(upgraded).ceiling).toBe(1)
  } finally {
    await fixture.close()
  }
})

it('seeds startup with a deliberate 1% ceiling from a fresh install', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    config.seeds.ceiling = 1
    await writeConfig(config)

    expect(seedFor(await readConfig(fixture.folder)).ceiling).toBe(1)
  } finally {
    await fixture.close()
  }
})
