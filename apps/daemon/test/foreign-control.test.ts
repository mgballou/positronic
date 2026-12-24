import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { machineLocks, type MachineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { runClaimResource } from '../src/claim.js'
import { archiveControlFiles } from '../src/inputs.js'
import { boot } from '../src/main.js'

it('archives controls for ended or stopped unclaimed runs and leaves live-run controls alone', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-foreign-control-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(control, { recursive: true })])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push(
    { name: 'night', at: '23:00', until: '08:00', on: true },
    { name: 'day', at: '08:00', until: '23:00', on: true },
    { name: 'morning', at: '09:00', until: '12:00', on: true },
    { name: 'evening', at: '17:00', until: '20:00', on: true },
    { name: 'reader', at: '21:00', until: '08:00', on: true },
    { name: 'reader2', at: '19:00', until: '20:00', on: true },
  )
  await writeConfig(config)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
  const dependencies = {
    instanceClaim: 'shared' as const,
    locks: machineLocks({ instance: config.name, root: lockRoot }),
    now: () => new Date(2026, 11, 13, 23, 30).getTime(),
    probeHarness: async () => {},
    sendPrompt: async () => {},
    reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
  }
  const bootRun = (lane: string, run: string) => boot(['--config', folder, '--lane', lane, '--run', run], env, dependencies)
  const ended = await bootRun('night', 'ended-run')
  await ended.log.append({ kind: 'run.ended', outcome: 'finished', at: ended.now, origin: { kind: 'schedule' }, causedBy: null })
  await ended.close()
  const stopped = await bootRun('day', 'stopped-run')
  await stopped.log.append({ kind: 'run.stopped', at: stopped.now, origin: { kind: 'schedule' }, causedBy: null })
  await stopped.close()
  const resumable = await bootRun('morning', 'resumable-run')
  let resumableOpen = true
  const stoppedClaimed = await bootRun('evening', 'stopped-claimed-run')
  await stoppedClaimed.log.append({ kind: 'run.stopped', at: stoppedClaimed.now, origin: { kind: 'schedule' }, causedBy: null })
  const reader = await bootRun('reader', 'reader-run')
  const reader2 = await bootRun('reader2', 'reader-two')
  const writeControl = async (name: string, runId: string) => writeFile(join(control, name), JSON.stringify({
    kind: 'control', verb: 'stop', runId, origin: { kind: 'human', via: 'cli' },
  }))
  try {
    await writeControl('001-ended.json', 'ended-run')
    await writeControl('002-stopped.json', 'stopped-run')
    await writeControl('003-resumable.json', 'resumable-run')
    await writeControl('004-stopped-claimed.json', 'stopped-claimed-run')

    await resumable.close()
    resumableOpen = false
    await Promise.all([reader.readInputs(), reader2.readInputs()])

    expect(await readdir(join(control, 'archive', 'ended-run'))).toContain('001-ended.json')
    expect(await readdir(join(control, 'archive', 'stopped-run'))).toContain('002-stopped.json')
    expect(await readdir(control)).toEqual(expect.arrayContaining(['003-resumable.json', '004-stopped-claimed.json']))
    const events = await reader.log.events()
    expect(events.filter((event) => event.kind === 'control.foreign').map((event) => event.path)).toEqual(expect.arrayContaining([
      join(control, '003-resumable.json'),
      join(control, '004-stopped-claimed.json'),
    ]))
  } finally {
    await reader.close()
    await reader2.close()
    await stoppedClaimed.close()
    if (resumableOpen) await resumable.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('reads on when another reader archived a stopped run\'s control before this one took its claim', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-foreign-race-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(control, { recursive: true })])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push(
    { name: 'day', at: '08:00', until: '23:00', on: true },
    { name: 'winner', at: '21:00', until: '08:00', on: true },
    { name: 'loser', at: '19:00', until: '20:00', on: true },
  )
  await writeConfig(config)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
  const locks = machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  const bootRun = (lane: string, run: string, held: MachineLocks = locks) =>
    boot(['--config', folder, '--lane', lane, '--run', run], env, {
      instanceClaim: 'shared' as const,
      locks: held,
      now: () => new Date(2026, 11, 13, 23, 30).getTime(),
      probeHarness: async () => {},
      sendPrompt: async () => {},
      reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
    })
  const stopped = await bootRun('day', 'stopped-run')
  await stopped.log.append({ kind: 'run.stopped', at: stopped.now, origin: { kind: 'schedule' }, causedBy: null })
  await stopped.close()
  const winner = await bootRun('winner', 'winner-run')
  // The loser has read the control and seen the stop; the winner archives the file before the loser's claim.
  let overtaken = 0
  const loser = await bootRun('loser', 'loser-run', {
    ...locks,
    acquire: async (target, options) => {
      if (target.kind === 'resource' && target.resource === runClaimResource(config.name, 'stopped-run')) {
        overtaken += 1
        await winner.readInputs()
      }
      return locks.acquire(target, options)
    },
  })
  try {
    await writeFile(join(control, '001-stopped.json'), JSON.stringify({
      kind: 'control', verb: 'stop', runId: 'stopped-run', origin: { kind: 'human', via: 'cli' },
    }))

    await loser.readInputs()

    expect(overtaken).toBe(1)
    expect(await readdir(join(control, 'archive', 'stopped-run'))).toEqual(['001-stopped.json'])
    expect(await readdir(control)).not.toContain('001-stopped.json')
    expect((await loser.log.events()).filter((event) => event.kind === 'control.foreign')).toEqual([])
  } finally {
    await loser.close()
    await winner.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

async function oneReader(run: (at: {
  readonly control: string
  readonly locks: MachineLocks
  readonly bootRun: (lane: string, run: string, held?: MachineLocks) => ReturnType<typeof boot>
}) => Promise<void>): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-foreign-fault-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  try {
    await Promise.all([mkdir(home), mkdir(folder), mkdir(control, { recursive: true })])
    const answers = ['nova', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push(
      { name: 'day', at: '08:00', until: '23:00', on: true },
      { name: 'reader', at: '21:00', until: '08:00', on: true },
    )
    await writeConfig(config)
    const locks = machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
    await run({
      control,
      locks,
      bootRun: (lane, id, held = locks) => boot(['--config', folder, '--lane', lane, '--run', id], { ...process.env, HOME: home, XDG_STATE_HOME: state }, {
        instanceClaim: 'shared' as const,
        locks: held,
        now: () => new Date(2026, 11, 13, 23, 30).getTime(),
        probeHarness: async () => {},
        sendPrompt: async () => {},
        reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
      }),
    })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

it('reads on when the claim on a stopped run cannot be released after its control was archived', async () => {
  await oneReader(async ({ control, locks, bootRun }) => {
    const stopped = await bootRun('day', 'stopped-run')
    await stopped.log.append({ kind: 'run.stopped', at: stopped.now, origin: { kind: 'schedule' }, causedBy: null })
    await stopped.close()
    const reader = await bootRun('reader', 'reader-run', {
      ...locks,
      acquire: async (target, options) => {
        const taken = await locks.acquire(target, options)
        if (taken.kind === 'busy' || target.kind !== 'resource' || target.resource !== runClaimResource('nova', 'stopped-run')) return taken
        return { ...taken, lock: { ...taken.lock, release: async () => { throw new Error('the lock file cannot be read') } } }
      },
    })
    try {
      await writeFile(join(control, '001-stopped.json'), JSON.stringify({
        kind: 'control', verb: 'stop', runId: 'stopped-run', origin: { kind: 'human', via: 'cli' },
      }))

      await reader.readInputs()

      expect(await readdir(join(control, 'archive', 'stopped-run'))).toEqual(['001-stopped.json'])
      expect((await reader.log.events()).filter((event) => event.kind === 'control.foreign')).toEqual([])
    } finally {
      await reader.close()
    }
  })
})

it('refuses a pool-cap change it cannot claim and reads on', async () => {
  await oneReader(async ({ control, bootRun }) => {
    const reader = await bootRun('reader', 'reader-run')
    try {
      await writeFile(join(control, 'archive'), '')
      await writeFile(join(control, '001-cap.json'), JSON.stringify({
        kind: 'pool-cap-change', runId: null, change: { pool: 'codex', previous: 2, next: 1 }, origin: { kind: 'human', via: 'cli' },
      }))

      await reader.readInputs()
      await reader.readInputs()

      expect(await readdir(control)).toContain('001-cap.json')
      const rejected = (await reader.log.events()).filter((event) => event.kind === 'control.rejected')
      expect(rejected).toHaveLength(1)
      expect(rejected[0]).toMatchObject({ path: join(control, '001-cap.json'), detail: expect.stringContaining('cannot be claimed') })
    } finally {
      await reader.close()
    }
  })
})

it('lets two readers file one ended run\'s controls', async () => {
  const control = await mkdtemp(join(tmpdir(), 'positronic-own-controls-'))
  try {
    const names = Array.from({ length: 20 }, (_, index) => `${String(index).padStart(3, '0')}.json`)
    for (const name of names) await writeFile(join(control, name), JSON.stringify({ runId: 'ended-run' }))

    const filed = await Promise.all([archiveControlFiles(control, 'ended-run'), archiveControlFiles(control, 'ended-run')])

    expect(filed.flat().sort()).toEqual(names.map((name) => join(control, 'archive', 'ended-run', name)))
    expect((await readdir(join(control, 'archive', 'ended-run'))).sort()).toEqual(names)
  } finally {
    await rm(control, { recursive: true, force: true })
  }
})
