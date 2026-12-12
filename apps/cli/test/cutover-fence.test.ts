import { execFile, spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultLocksRoot, machineLocks } from '@positronic/locks'

import type { AdoptOptions, CutoverStep } from '../src/adopt.js'
import { adopt } from '../src/adopt.js'
import { hashes } from '../src/adoption-safety.js'
import { clearStaleFence, fencePath, ownHolder, raiseFence, refuseIfFenced } from '../src/cutover-marker.js'
import type { FenceRecord } from '../src/cutover-marker.js'
import { liftOwnedFence, withFenceMutation } from '../src/cutover-fence.js'
import { readInstanceList } from '../src/instance-list.js'
import { wake } from '../src/schedule-command.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt', import.meta.url))
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const exec = promisify(execFile)
const box = { root: '', home: '', folder: '', backup: '', env: {} as Record<string, string> }

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-cutover-'))
  box.home = join(box.root, 'home')
  box.folder = join(box.root, 'instance')
  box.backup = join(box.root, 'backup')
  box.env = { HOME: box.home, XDG_STATE_HOME: join(box.home, 'state') }
  await cp(fixture, box.folder, { recursive: true })
  await cp(fixture, box.backup, { recursive: true })
})

afterEach(async () => {
  await rm(box.root, { recursive: true, force: true })
})

const options = (extra: Partial<AdoptOptions> = {}): AdoptOptions => ({ home: box.home, env: box.env, backup: fixture, ...extra })
const state = (): string => join(box.env['XDG_STATE_HOME']!, 'positronic', 'sample')
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)

describe('cutover fence ownership', () => {
  it('keeps a newer adopter fence when the older owner cleans up, then lets its owner clear it', async () => {
    const path = fencePath('adoption-race', box.env, box.home)
    await mkdir(join(box.root, 'home/state/positronic/machine/cutover'), { recursive: true })
    const record = (ownerToken: string) => ({ instance: 'adoption-race', release: '1.2.3', source: {}, ownerToken })

    // The newer adopter has replaced the older fence between its raise and cleanup.
    await writeFile(path, `${JSON.stringify(record('older-owner'))}\n`)
    await writeFile(path, `${JSON.stringify(record('newer-owner'))}\n`)
    await liftOwnedFence('adoption-race', box.env, box.home, 'older-owner')

    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(record('newer-owner'))
    await liftOwnedFence('adoption-race', box.env, box.home, 'newer-owner')
    expect(await exists(path)).toBe(false)
  })
})

/** The log of a run whose row started and never wrote a sentinel. */
const activeLog = [
  '{"id":"e1","kind":"run.started","at":1,"origin":{"kind":"schedule"},"causedBy":null}',
  '{"id":"e2","kind":"queue.loaded","at":2,"tasks":[{"id":"sample-task","budget":1,"minutes":60000,"lock":null}],"causedBy":null}',
  '{"id":"e3","kind":"task.started","at":3,"task":"sample-task","pane":"p1","causedBy":null}',
  '',
].join('\n')

/** Nothing the refused or rolled-back cutover may leave behind. */
async function expectOldOwnerOpen(sourceBefore: Record<string, string>): Promise<void> {
  expect(await exists(join(box.folder, '.positronic-version'))).toBe(false)
  expect(await exists(state())).toBe(false)
  expect(await exists(fencePath('sample', box.env, box.home))).toBe(false)
  expect((await readInstanceList(box.home, box.env)).instances).toEqual([])
  expect(await hashes(join(box.folder, 'var'))).toEqual(sourceBefore)
  expect(await readFile(join(box.folder, 'queue.json'), 'utf8')).toBe(await readFile(join(fixture, 'queue.json'), 'utf8'))
}

describe('cutover refuses before it changes anything', () => {
  it('refuses while a row is running', async () => {
    await writeFile(join(box.folder, 'var/runs/run-one/log.jsonl'), activeLog)
    const before = await hashes(join(box.folder, 'var'))

    await expect(adopt(box.folder, '1.2.3', options({ backup: box.folder }))).rejects.toThrow(/active-row: row sample-task is running in run run-one/)
    await expectOldOwnerOpen(before)
  })

  it('refuses while the instance owns a live machine lock, and says it never transfers one', async () => {
    const locks = machineLocks({ instance: 'sample', root: defaultLocksRoot(box.env, box.home) })
    const held = await locks.acquire({ kind: 'resource', resource: 'daemon-lane-night' })
    expect(held.kind).toBe('held')
    const before = await hashes(join(box.folder, 'var'))
    try {
      await expect(adopt(box.folder, '1.2.3', options())).rejects.toThrow(/owned-lock: machine lock daemon-lane-night\.json is held by pid .*never transferred/)
      await expectOldOwnerOpen(before)
    } finally {
      if (held.kind === 'held') await held.lock.release()
    }
  })

  it('ignores a lock whose holder is dead', async () => {
    const mine = machineLocks({ instance: 'sample', root: defaultLocksRoot(box.env, box.home) })
    const held = await mine.acquire({ kind: 'resource', resource: 'stale-lock' })
    try {
      await expect(adopt(box.folder, '1.2.3', options({ probe: { alive: () => false, startedAt: () => null } }))).resolves.toMatchObject({ adopted: true })
    } finally {
      if (held.kind === 'held') await held.lock.release()
    }
  })

  it('ignores a live lock that another instance owns', async () => {
    const other = machineLocks({ instance: 'other', root: defaultLocksRoot(box.env, box.home) })
    const held = await other.acquire({ kind: 'resource', resource: 'other-lock' })
    try {
      await expect(adopt(box.folder, '1.2.3', options())).resolves.toMatchObject({ adopted: true })
    } finally {
      if (held.kind === 'held') await held.lock.release()
    }
  })

  it('refuses while a control file has no receipt in any run log', async () => {
    await mkdir(join(box.folder, 'var/control'), { recursive: true })
    await writeFile(join(box.folder, 'var/control/1-pause-1-ab.json'), '{}')
    const before = await hashes(join(box.folder, 'var'))

    await expect(adopt(box.folder, '1.2.3', options({ backup: box.folder }))).rejects.toThrow(/in-flight-intake: control file 1-pause-1-ab\.json has no receipt/)
    await expectOldOwnerOpen(before)
  })

  it('refuses while a control or queue write has not landed', async () => {
    await mkdir(join(box.folder, 'var/control'), { recursive: true })
    await writeFile(join(box.folder, 'var/control/.1-pause-1-ab.json.99-abc.tmp'), '{')
    await writeFile(join(box.folder, '.queue.json.99-abc.tmp'), '[')
    const before = await hashes(join(box.folder, 'var'))

    await expect(adopt(box.folder, '1.2.3', options({ backup: box.folder }))).rejects.toThrow(/control write \.1-pause-1-ab\.json\.99-abc\.tmp has not landed[^]*queue write \.queue\.json\.99-abc\.tmp has not landed/)
    await rm(join(box.folder, '.queue.json.99-abc.tmp'))
    await expect(exists(fencePath('sample', box.env, box.home))).resolves.toBe(false)
    expect(await hashes(join(box.folder, 'var'))).toEqual(before)
  })

  it('names every blocker in one refusal, also in dry-run', async () => {
    await writeFile(join(box.folder, 'var/runs/run-one/log.jsonl'), activeLog)
    await mkdir(join(box.folder, 'var/control'), { recursive: true })
    await writeFile(join(box.folder, 'var/control/1-pause-1-ab.json'), '{}')

    await expect(adopt(box.folder, '1.2.3', options({ backup: box.folder, dryRun: true }))).rejects.toThrow(/active-row[^]*in-flight-intake/)
  })

  it('lets a control file through once a log records its receipt', async () => {
    await mkdir(join(box.folder, 'var/control'), { recursive: true })
    await writeFile(join(box.folder, 'var/control/1-pause-1-ab.json'), '{}')
    const log = join(box.folder, 'var/runs/run-one/log.jsonl')
    await writeFile(log, `${await readFile(log, 'utf8')}{"id":"e2","kind":"control.rejected","path":"/old/control/1-pause-1-ab.json","detail":"x","at":2,"causedBy":null}\n`)

    await expect(adopt(box.folder, '1.2.3', options({ backup: box.folder }))).resolves.toMatchObject({ adopted: true })
  })
})

describe('a row a lost run never ended', () => {
  const STARTED = Date.parse('2026-11-19T21:00:00Z')
  /** A run that claimed `lane`, started a row, and died before logging its end. */
  const lostRun = (run: string, lane: string, at: number, task = 'sample-task'): string => [
    `{"id":"c1","kind":"run.claimed","at":${String(at)},"runId":"${run}","lane":"${lane}","title":"${lane}","origin":{"kind":"schedule"},"causedBy":null}`,
    `{"id":"c2","kind":"run.started","at":${String(at + 1)},"origin":{"kind":"schedule"},"causedBy":null}`,
    `{"id":"c3","kind":"queue.loaded","at":${String(at + 2)},"tasks":[{"id":"${task}","budget":1,"minutes":60000,"lock":null}],"causedBy":null}`,
    `{"id":"c4","kind":"task.started","at":${String(at + 3)},"task":"${task}","pane":"p1","causedBy":null}`,
    '',
  ].join('\n')
  const writeRun = async (run: string, raw: string): Promise<void> => {
    await mkdir(join(box.folder, 'var', 'runs', run), { recursive: true })
    await writeFile(join(box.folder, 'var', 'runs', run, 'log.jsonl'), raw)
  }
  const record = async (name: string, finishedAt: string): Promise<void> => {
    await mkdir(join(box.folder, 'var', 'dispatch', 'done', 'archive'), { recursive: true })
    await writeFile(join(box.folder, 'var', 'dispatch', 'done', 'archive', name), JSON.stringify({
      task: 'sample-task', status: 'done', finished_at: finishedAt, outcome: 'Done.', next: null, produced: [],
    }))
  }
  const dryRun = () => adopt(box.folder, '1.2.3', options({ backup: box.folder, dryRun: true }))

  it('counts it ended once a completion record finished after it started', async () => {
    await writeRun('lost-night', lostRun('lost-night', 'night', STARTED))
    await record('1-sample-task.json', '2026-11-19T21:30:00-05:00')

    await expect(dryRun()).resolves.toMatchObject({ adopted: false })
  })

  it('still refuses when the only record finished before the row started', async () => {
    await writeRun('lost-night', lostRun('lost-night', 'night', STARTED))
    await record('sample-task.json', '2026-11-19T20:00:00Z')

    await expect(dryRun()).rejects.toThrow(/active-row: row sample-task is running in run lost-night/)
  })

  it('counts it ended once a later run claimed the same lane, and not for another lane', async () => {
    await writeRun('lost-night', lostRun('lost-night', 'night', STARTED))
    await writeRun('next-daily', lostRun('next-daily', 'daily', STARTED + 86_400_000, 'other-task'))

    await expect(dryRun()).rejects.toThrow(/row sample-task is running in run lost-night[^]*row other-task is running in run next-daily/)

    await writeRun('next-night', lostRun('next-night', 'night', STARTED + 86_400_000, 'third-task'))
    const refusal = await dryRun().then(() => '', (error: unknown) => String(error))
    expect(refusal).not.toContain('lost-night')
    expect(refusal).toContain('row third-task is running in run next-night')
  })
})

describe('a drained cutover', () => {
  it('fences old intake and dispatch before the snapshot, adopts once, and opens the new owner', async () => {
    const steps: string[] = []
    const probes: Record<string, unknown> = {}
    const boundary = async (step: CutoverStep): Promise<void> => {
      steps.push(`${step}: state ${(await exists(state())) ? 'copied' : 'absent'}, marker ${(await exists(join(box.folder, '.positronic-version'))) ? 'written' : 'absent'}`)
      if (step !== 'fenced') return
      // The real CLI entry point, run while the fence is up and before any copy.
      probes['control'] = await exec(tsx, [bin, 'stop', '--run', 'run-one', '--instance', 'sample'], { env: { ...process.env, ...box.env } }).then(
        () => ({ code: 0, stderr: '' }), (thrown: { code: number; stderr: string }) => ({ code: thrown.code, stderr: thrown.stderr }),
      )
      vi.stubEnv('XDG_STATE_HOME', box.env['XDG_STATE_HOME']!)
      vi.stubEnv('HOME', box.home)
      const dispatcher = join(box.root, 'dispatcher')
      await mkdir(dispatcher, { recursive: true })
      await writeFile(join(dispatcher, 'positronic.config.json'), (await readFile(join(fixture, 'positronic.config.json'), 'utf8')).replaceAll('/neutral/sample', dispatcher))
      probes['wake'] = await wake(dispatcher, 'night').then(() => 'ran', (thrown: unknown) => String(thrown))
      vi.unstubAllEnvs()
    }

    const result = await adopt(box.folder, '1.2.3', options({ boundary }))

    expect(result.adopted).toBe(true)
    expect(steps).toEqual([
      'fenced: state absent, marker absent',
      'snapshotted: state copied, marker absent',
      'enabled: state copied, marker written',
    ])
    expect(probes['control']).toMatchObject({ code: 1 })
    expect((probes['control'] as { stderr: string }).stderr).toContain('control: sample is fenced for cutover')
    expect(String(probes['wake'])).toContain('wake: sample is fenced for cutover')
    expect(await exists(fencePath('sample', box.env, box.home))).toBe(false)
    expect(await readFile(join(box.folder, '.positronic-version'), 'utf8')).toBe('1.2.3\n')
    expect((await readInstanceList(box.home, box.env)).instances.map(({ name }) => name)).toEqual(['sample'])
    expect(await hashes(state())).toEqual(await hashes(join(fixture, 'var')))

    // A second adoption enables nothing, then the new owner takes control writes.
    expect(await adopt(box.folder, '1.2.3', options())).toMatchObject({ adopted: false })
    const written = await exec(tsx, [bin, 'stop', '--run', 'run-one', '--instance', 'sample'], { env: { ...process.env, ...box.env } })
    expect(written.stdout).toContain(join(state(), 'control'))
  })

  it('records the source state in the fence while it is up', async () => {
    let recorded: unknown
    await adopt(box.folder, '1.2.3', options({
      boundary: async (step) => { if (step === 'fenced') recorded = JSON.parse(await readFile(fencePath('sample', box.env, box.home), 'utf8')) },
    }))

    expect(recorded).toEqual({
      instance: 'sample',
      release: '1.2.3',
      source: await hashes(join(fixture, 'var')),
      holder: { pid: process.pid, started: expect.any(Number) as number },
      ownerToken: expect.any(String) as string,
    })
  })
})

describe('a failure at any boundary reopens the old owner', () => {
  it.each(['fenced', 'snapshotted', 'enabled'] as const)('rolls back when the cutover stops at %s', async (stop) => {
    const before = await hashes(join(box.folder, 'var'))
    const boundary = (step: CutoverStep): void => { if (step === stop) throw new Error(`stopped at ${step}`) }

    await expect(adopt(box.folder, '1.2.3', options({ boundary }))).rejects.toThrow(`stopped at ${stop}`)
    await expectOldOwnerOpen(before)

    // No duplicate claim and no lost intake: the same cutover now runs clean and the old owner takes writes meanwhile.
    expect((await exec(tsx, [bin, 'stop', '--run', 'run-one', '--instance', 'sample'], { env: { ...process.env, ...box.env } })).stdout).toContain('control')
    await rm(join(state(), 'control'), { recursive: true, force: true })
    await rm(state(), { recursive: true, force: true })
  })

  it('rolls back a mapped legacy config together with the rest', async () => {
    await rm(join(box.folder, 'positronic.config.json'))
    const legacy = fileURLToPath(new URL('./fixtures/adopt-legacy', import.meta.url))
    await cp(legacy, box.folder, { recursive: true })
    const before = await hashes(join(box.folder, 'var'))

    await expect(adopt(box.folder, '1.2.3', options({ backup: legacy, boundary: (step) => { if (step === 'enabled') throw new Error('stopped') } }))).rejects.toThrow('stopped')
    expect(await readdir(box.folder)).not.toContain('positronic.config.json')
    expect(await readdir(box.folder)).not.toContain('.positronic-version')
    expect(await hashes(join(box.folder, 'var'))).toEqual(before)
    expect(await exists(fencePath('sample', box.env, box.home))).toBe(false)
  })

  it('rolls back when the source changes after the fence goes up', async () => {
    const before = await hashes(join(box.folder, 'var'))
    const boundary = async (step: CutoverStep): Promise<void> => {
      if (step === 'fenced') await writeFile(join(box.folder, 'var/late.txt'), 'written by the old owner after the fence')
    }

    await expect(adopt(box.folder, '1.2.3', options({ boundary }))).rejects.toThrow('the source changed after the fence went up')
    await rm(join(box.folder, 'var/late.txt'))
    await expectOldOwnerOpen(before)
  })

  it('lifts the fence when another run wrote the same release marker first', async () => {
    // The marker race: createFile loses, the marker already records this release, and adopt returns without a throw.
    const boundary = async (step: CutoverStep): Promise<void> => {
      if (step === 'snapshotted') await writeFile(join(box.folder, '.positronic-version'), '1.2.3\n')
    }

    const result = await adopt(box.folder, '1.2.3', options({ boundary }))

    expect(result.adopted).toBe(false)
    expect(await exists(fencePath('sample', box.env, box.home))).toBe(false)
    expect((await exec(tsx, [bin, 'stop', '--run', 'run-one', '--instance', 'sample'], { env: { ...process.env, ...box.env } })).stdout).toContain('control')
  })

  it('refuses a second cutover while one holds the fence, and leaves that fence alone', async () => {
    let inner: unknown
    await adopt(box.folder, '1.2.3', options({
      boundary: async (step) => {
        if (step !== 'fenced') return
        inner = await adopt(box.folder, '1.2.3', options()).then(() => 'adopted', (thrown: unknown) => String(thrown))
      },
    }))

    expect(String(inner)).toContain('fence-held')
    expect(await readFile(join(box.folder, '.positronic-version'), 'utf8')).toBe('1.2.3\n')
  })
})

describe('positronic init --adopt at the cutover boundary', () => {
const adoptCli = async (...extra: string[]) => {
    await rm(box.backup, { recursive: true, force: true })
    await cp(box.folder, box.backup, { recursive: true })
    return await exec(tsx, [bin, 'init', '--adopt', box.folder, '--backup', box.backup, ...extra], { env: { ...process.env, ...box.env } })
  }
  const refusal = async (): Promise<{ code: number; stderr: string }> => adoptCli().then(
    () => ({ code: 0, stderr: '' }), (thrown: { code: number; stderr: string }) => ({ code: thrown.code, stderr: thrown.stderr }),
  )

  it('refuses each blocker with exit 1, then adopts the drained instance', async () => {
    // Active row.
    const log = join(box.folder, 'var/runs/run-one/log.jsonl')
    const drainedLog = await readFile(log, 'utf8')
    await writeFile(log, activeLog)
    const active = await refusal()
    expect(active.code).toBe(1)
    expect(active.stderr).toContain('active-row: row sample-task is running')
    await writeFile(log, drainedLog)

    // Owned lock.
    const held = await machineLocks({ instance: 'sample', root: defaultLocksRoot(box.env, box.home) }).acquire({ kind: 'resource', resource: 'daemon-lane-night' })
    const locked = await refusal()
    if (held.kind === 'held') await held.lock.release()
    expect(locked.code).toBe(1)
    expect(locked.stderr).toContain('owned-lock: machine lock daemon-lane-night.json')

    // In-flight intake.
    await mkdir(join(box.folder, 'var/control'), { recursive: true })
    await writeFile(join(box.folder, 'var/control/.1-stop-1-ab.json.9-ab.tmp'), '{')
    const intake = await refusal()
    expect(intake.code).toBe(1)
    expect(intake.stderr).toContain('in-flight-intake: control write')
    await rm(join(box.folder, 'var/control'), { recursive: true })

    // Nothing above changed the instance; the drained run adopts and leaves no fence.
    expect(await exists(join(box.folder, '.positronic-version'))).toBe(false)
    expect(await exists(state())).toBe(false)
    const adopted = await adoptCli()
    expect(adopted.stdout).toContain(`state: ${state()}`)
    expect(await exists(join(box.folder, '.positronic-version'))).toBe(true)
    expect(await exists(fencePath('sample', box.env, box.home))).toBe(false)
  })
})

/** A pid that held a fence and is gone: a real child that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
  return Number(child.stdout)
}

/** A fence record as a killed cutover left it. */
async function leaveFence(holder: { pid: number; started: number } | null): Promise<string> {
  const path = fencePath('sample', box.env, box.home)
  await mkdir(join(path, '..'), { recursive: true })
  const record = { instance: 'sample', release: '1.2.3', source: {}, ...(holder === null ? {} : { holder }) }
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`)
  return path
}

const control = (): Promise<{ code: number; stderr: string }> => exec(tsx, [bin, 'stop', '--run', 'run-one', '--instance', 'sample'], { env: { ...process.env, ...box.env } }).then(
  () => ({ code: 0, stderr: '' }), (thrown: { code: number; stderr: string }) => ({ code: thrown.code, stderr: thrown.stderr }),
)

describe('a fence left by a dead cutover', () => {
  it('is reported as stale by the control writer, with the exact removal step', async () => {
    const path = await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })

    const refused = await control()

    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('control: sample is fenced for cutover, but the cutover that raised the fence has died')
    expect(refused.stderr).toContain(`fix: run positronic init --adopt again, which clears it, or remove ${path}`)
  })

  it('is reported as stale by wake', async () => {
    const path = await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })
    vi.stubEnv('XDG_STATE_HOME', box.env['XDG_STATE_HOME']!)
    vi.stubEnv('HOME', box.home)
    const dispatcher = join(box.root, 'dispatcher')
    await mkdir(dispatcher, { recursive: true })
    await writeFile(join(dispatcher, 'positronic.config.json'), (await readFile(join(fixture, 'positronic.config.json'), 'utf8')).replaceAll('/neutral/sample', dispatcher))
    try {
      const refused = await wake(dispatcher, 'night').then(() => 'ran', (thrown: unknown) => String(thrown))
      expect(refused).toContain('the cutover that raised the fence has died')
      expect(refused).toContain(path)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('still refuses with the plain wait message while a live process holds it', async () => {
    // This test process is the holder: its pid is alive and its start time is its own.
    await leaveFence({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000) })

    const refused = await control()

    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('control: sample is fenced for cutover; fix: wait for adoption to finish')
    expect(refused.stderr).not.toContain('died')
  })

  it('is stale when a live process has reused the pid at a different start time', async () => {
    const now = Date.now()
    await leaveFence({ pid: process.pid, started: now - 24 * 3_600_000 })
    const reusedPid = { alive: () => true, startedAt: (): number => now }

    await expect(refuseIfFenced('sample', box.env, box.home, 'control', reusedPid))
      .rejects.toThrow('the cutover that raised the fence has died')
  })

  it('names the removal step even when an older fence records no holder', async () => {
    const path = await leaveFence(null)

    const refused = await control()

    expect(refused.stderr).toContain('wait for adoption to finish')
    expect(refused.stderr).toContain(`if no cutover is running, remove ${path}`)
  })

})

describe('the next cutover over a fence left by a dead cutover', () => {
  it('serializes overlapping stale cleanup attempts and lets the owner lift its fence', async () => {
    const path = await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })
    let cleaned!: () => void
    let continueFirst!: () => void
    const staleWasCleared = new Promise<void>((resolve) => { cleaned = resolve })
    const finishFirst = new Promise<void>((resolve) => { continueFirst = resolve })
    const probe = { alive: () => false, startedAt: (): number | null => null }
    const record = (ownerToken: string): FenceRecord & { readonly ownerToken: string } => ({
      instance: 'sample', release: '1.2.3', source: {}, holder: ownHolder(), ownerToken,
    })

    const winner = withFenceMutation('sample', box.env, box.home, async () => {
      expect(await clearStaleFence('sample', box.env, box.home, probe)).toContain('cleared a stale cutover fence')
      cleaned()
      await finishFirst
      expect(await raiseFence('sample', box.env, box.home, record('winner'))).toBe(true)
    })
    await staleWasCleared

    let delayedCleanupEntered = false
    const delayedCleanup = withFenceMutation('sample', box.env, box.home, async () => {
      delayedCleanupEntered = true
      expect(await clearStaleFence('sample', box.env, box.home)).toBeNull()
      expect(await raiseFence('sample', box.env, box.home, record('delayed'))).toBe(false)
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(delayedCleanupEntered).toBe(false)

    continueFirst()
    await Promise.all([winner, delayedCleanup])
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ ownerToken: 'winner' })

    await liftOwnedFence('sample', box.env, box.home, 'winner')
    expect(await exists(path)).toBe(false)
  })

  it('is cleared by the next cutover, which names why and then adopts', async () => {
    const path = await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })

    const result = await adopt(box.folder, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(result.output).toContain('cleared a stale cutover fence for sample: the cutover that raised it (pid ')
    expect(result.output).toContain('is gone')
    expect(await exists(path)).toBe(false)
    expect(await readFile(join(box.folder, '.positronic-version'), 'utf8')).toBe('1.2.3\n')
  })

  it('is cleared by the real init --adopt command, and the old owner takes writes after', async () => {
    await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })

    const adopted = await exec(tsx, [bin, 'init', '--adopt', box.folder, '--backup', fixture], { env: { ...process.env, ...box.env } })

    expect(adopted.stdout).toContain('cleared a stale cutover fence for sample')
    expect(await exists(fencePath('sample', box.env, box.home))).toBe(false)
    expect((await control()).code).toBe(0)
  })

  it('is cleared when the cutover already enabled the marker and died before lifting', async () => {
    await writeFile(join(box.folder, '.positronic-version'), '1.2.3\n')
    const path = await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })

    const result = await adopt(box.folder, '1.2.3', options())

    expect(result.output).toContain('cleared a stale cutover fence')
    expect(await exists(path)).toBe(false)
  })

  it('is reported but left alone by a dry run', async () => {
    const path = await leaveFence({ pid: deadPid(), started: Date.now() - 60_000 })

    await expect(adopt(box.folder, '1.2.3', options({ dryRun: true }))).rejects.toThrow(/fence-held: the cutover that raised the fence for sample has died; fix: run positronic init --adopt again/)
    expect(await exists(path)).toBe(true)
  })

  it('is not cleared while a live process holds it', async () => {
    const path = await leaveFence({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000) })
    const before = await readFile(path, 'utf8')

    await expect(adopt(box.folder, '1.2.3', options())).rejects.toThrow(/fence-held: another cutover holds the fence for sample/)
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await exists(join(box.folder, '.positronic-version'))).toBe(false)
  })

  it('is left alone when the probe cannot read the holder start time', async () => {
    // An unreadable start says nothing; the fence stays live rather than be cleared on a guess.
    const path = await leaveFence({ pid: process.pid, started: Date.now() - 24 * 3_600_000 })
    const probe = { alive: () => true, startedAt: (): number | null => null }

    await expect(adopt(box.folder, '1.2.3', options({ probe }))).rejects.toThrow(/fence-held: another cutover holds the fence/)
    expect(await exists(path)).toBe(true)
  })
})
