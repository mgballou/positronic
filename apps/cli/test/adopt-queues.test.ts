import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { assertQueuesAdoptable, formatQueueInventory, inventoryQueues } from '../src/adopt-queues.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt-directory-queue', import.meta.url))
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const exec = promisify(execFile)
const lanes = ['morning', 'night', 'noon']
const box = { root: '', instance: '', backup: '' }

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-adopt-queues-'))
  box.instance = join(box.root, 'instance')
  box.backup = join(box.root, 'backup')
  await cp(fixture, box.instance, { recursive: true })
  await cp(fixture, box.backup, { recursive: true })
})

afterEach(async () => {
  await rm(box.root, { recursive: true, force: true })
})

async function snapshot(folder: string, root = folder): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) Object.assign(result, await snapshot(path, root))
    else if (entry.isFile()) result[relative(root, path)] = (await readFile(path)).toString('base64')
  }
  return result
}

const task = (name: string, lane: string, after?: string[]) => ({
  name,
  lane,
  ...(after === undefined ? {} : { preconditions: [{ kind: 'after', tasks: after }] }),
})

describe('a task the old engine ran again', () => {
  it.each([
    { first: 'blocked', firstAt: '2026-11-29T10:00:00Z', second: 'done', secondAt: '2026-11-30T10:00:00Z', final: 'done' },
    { first: 'done', firstAt: '2026-11-30T10:00:00Z', second: 'blocked', secondAt: '2026-11-29T10:00:00Z', final: 'done' },
    { first: 'done', firstAt: '2026-11-29T10:00:00Z', second: 'blocked', secondAt: '2026-11-30T10:00:00Z', final: 'blocked' },
  ])('takes the record that finished last when a task ran again: $first then $second, final $final', async ({ first, firstAt, second, secondAt, final }) => {
    // What the old engine leaves when a task stops and is run again: `<task>.json`, then `<n>-<task>.json`.
    const archive = join(box.instance, 'var/dispatch/done/archive')
    await mkdir(archive, { recursive: true })
    const record = (status: string, at: string) => JSON.stringify({ task: 'alpha', status, finished_at: at, outcome: 'Ran.', next: null, produced: [] })
    await rm(join(box.instance, 'var/dispatch/done/2-alpha.json'))
    await rm(join(box.instance, 'var/dispatch/done/alpha.json'))
    await writeFile(join(archive, 'alpha.json'), record(first, firstAt))
    await writeFile(join(archive, '1-alpha.json'), record(second, secondAt))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems).toEqual([])
    expect(inventory.rows.find(row => row.id === 'alpha')?.status).toBe(final)
  })
})

describe('rows the daemon would refuse', () => {
  // Road map, 4 December: the dry run listed every row as queued while the daemon refused 19 of 22.
  // The dry run now passes each queued row through the loader's own mapping and prints each refusal.
  it('names each row the queue loader would refuse, and takes the old engine\'s row conventions', async () => {
    const home = join(box.root, 'home')
    const row = (name: string, extra: Record<string, unknown>) => ({
      name, lane: 'night', brief: `Do ${name}.`, cwd: `~/work/${name}`, lock: null, budget_minutes: 60, plan_minutes: 30, ...extra,
    })
    await writeFile(join(box.instance, 'queue/night/zz-shapes.json'), JSON.stringify([
      row('home-row', {}),
      row('noted-row', { preconditions: [{ kind: 'always', why: 'Runs any night.' }] }),
      row('worktree-row', { cwd: '~/projects/arcade-push-f4ee6ae', lock: 'arcade-ch1' }),
      row('desk-row', { cwd: box.instance, lock: 'other-repo' }),
      row('relative-row', { cwd: 'projects/somewhere' }),
    ]))

    const inventory = await inventoryQueues(box.instance, lanes, home)

    expect(inventory.problems).toEqual([])
    const refused = inventory.refusals.filter(({ row }) => row.path === 'queue/night/zz-shapes.json').map(({ row, why }) => [row.id, why])
    expect(refused).toEqual([
      ['desk-row', 'foreignTarget: cwd resolves to instance but lock names other-repo'],
      ['relative-row', 'cwd: Invalid string: must start with "/"'],
    ])
    expect(formatQueueInventory(inventory)).toContain(
      'queue row desk-row: the daemon would refuse it at queue/night/zz-shapes.json#4: foreignTarget: cwd resolves to instance but lock names other-repo\n')
  })

  // Real input, read only: every row in the live instance's lanes. Set POSITRONIC_ADOPTED_FOLDER to the folder.
  const live = process.env['POSITRONIC_ADOPTED_FOLDER']
  it.skipIf(live === undefined)('maps every live lane row without a home, note or lock refusal', async () => {
    const folder = live!
    // The old engine's config keys its lanes by name.
    const config = JSON.parse(await readFile(join(folder, 'assistant.config.json'), 'utf8')) as { lanes?: Record<string, unknown> }
    const inventory = await inventoryQueues(folder, Object.keys(config.lanes ?? {}), process.env['HOME'])
    const queued = inventory.rows.filter(row => row.status === 'queued' || row.status === 'pending')
    console.log(`live rows: ${queued.length} queued or pending, ${inventory.refusals.length} the daemon would refuse`)
    for (const { row, why } of inventory.refusals) console.log(`  ${row.id}: ${why}`)
    const ours = inventory.refusals.filter(({ why }) => /must start with "\/"|Unrecognized key: "why"|foreignTarget/.test(why))
    expect(ours.map(({ row, why }) => `${row.id}: ${why}`)).toEqual([])
  })
})

describe('directory queue inventory', () => {
  it('enumerates every lane file, pending row, dependency, status, and completion in stable order', async () => {
    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.lanes.find(lane => lane.name === 'night')).toEqual({
      name: 'night',
      files: ['queue/night/21-planner.json', 'queue/night/tasks.json'],
      rows: 4,
    })
    expect(inventory.rows.map(row => [row.id, row.lane, row.status, row.after, row.path, row.index])).toEqual([
      ['epsilon', 'morning', 'queued', [], 'queue/morning/10-proposal.json', 1],
      ['gamma', 'night', 'queued', ['beta', 'earlier'], 'queue/night/21-planner.json', 1],
      ['delta', 'night', 'queued', [], 'queue/night/21-planner.json', 2],
      ['alpha', 'night', 'done', [], 'queue/night/tasks.json', 1],
      ['beta', 'night', 'blocked', ['alpha'], 'queue/night/tasks.json', 2],
      ['parked', 'noon', 'queued', [], 'queue/noon/old.json', 1],
      ['eta', 'pending', 'pending', [], 'queue/pending/batch.json', 1],
      ['zeta', 'pending', 'pending', ['epsilon'], 'queue/pending/go-ahead.json', 1],
    ])
    const finishedAt = Date.parse('2026-10-01T00:00:00Z')
    expect(inventory.completions).toEqual([
      { id: 'alpha', path: 'var/dispatch/done/2-alpha.json', status: 'done', finishedAt },
      { id: 'alpha', path: 'var/dispatch/done/alpha.json', status: 'done', finishedAt },
      { id: 'beta', path: 'var/dispatch/done/beta.json', status: 'blocked', finishedAt },
      { id: 'earlier', path: 'var/dispatch/done/archive/earlier.json', status: 'done', finishedAt },
    ])
    expect(inventory.problems).toEqual([])
  })

  it('refuses rows in an unconfigured folder that holds a tasks.json, which the legacy core reads as a lane', async () => {
    await mkdir(join(box.instance, 'queue/rogue'), { recursive: true })
    await writeFile(join(box.instance, 'queue/rogue/tasks.json'), JSON.stringify([task('rogue', 'rogue')]))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.rows.some(row => row.id === 'rogue')).toBe(true)
    expect(inventory.problems.join('\n')).toContain('adopted config has no lane rogue')
    expect(() => assertQueuesAdoptable(inventory)).toThrow('nothing was changed')
  })

  it('refuses a duplicate row identity across queue files and pending', async () => {
    await writeFile(join(box.instance, 'queue/pending/duplicate.json'), JSON.stringify([task('alpha', 'pending')]))

    await expect(inventoryQueues(box.instance, lanes)).resolves.toMatchObject({
      problems: [expect.stringContaining('alpha is already queued')],
    })
  })

  it('refuses a missing dependency and a row assigned to a different lane', async () => {
    await writeFile(join(box.instance, 'queue/morning/00-invalid.json'), JSON.stringify([task('missing-dep', 'night', ['not-present'])]))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems.join('\n')).toContain('names lane "night" but sits in lane morning')
    expect(inventory.problems.join('\n')).toContain('waits on not-present')
  })

  it('refuses conflicting completion statuses for a collision copy', async () => {
    const path = join(box.instance, 'var/dispatch/done/2-alpha.json')
    const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify({ ...record, status: 'blocked' }))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems.join('\n')).toContain('conflicts with another completion record')
  })

  it('refuses a completion record with no status', async () => {
    const path = join(box.instance, 'var/dispatch/done/beta.json')
    const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    delete record['status']
    await writeFile(path, JSON.stringify(record))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems.join('\n')).toContain('completion for beta has no status')
  })

  it('runs the actual adoption dry-run, prints every inventory record, and leaves the input unchanged', async () => {
    const before = await snapshot(box.instance)
    const { stdout } = await exec(tsx, [bin, 'init', '--adopt', box.instance, '--backup', box.backup, '--dry-run'], {
      timeout: 60_000,
      env: { ...process.env, HOME: join(box.root, 'home'), XDG_STATE_HOME: join(box.root, 'state') },
    })

    expect(stdout).toContain('queue lane night: 2 files, 4 rows\n')
    expect(stdout).toContain('queue lane noon: 1 file, 1 row\n')
    expect(stdout).toContain('queue row beta: lane night, status blocked, after alpha, at queue/night/tasks.json#2\n')
    expect(stdout).toContain('queue row zeta: lane pending, status pending, after epsilon, at queue/pending/go-ahead.json#1\n')
    expect(stdout).toContain('completion alpha: status done, at var/dispatch/done/2-alpha.json\n')
    expect(stdout).toContain('completion earlier: status done, at var/dispatch/done/archive/earlier.json\n')
    expect(await snapshot(box.instance)).toEqual(before)
  })
})

describe('pending row destinations', () => {
  it('refuses a pending row whose destination lane the adopted config lacks', async () => {
    await writeFile(join(box.instance, 'queue/pending/ghost.json'), JSON.stringify(task('ghost', 'nowhere')))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems).toEqual([expect.stringContaining('ghost names lane "nowhere" but the adopted config has no lane nowhere')])
    expect(() => assertQueuesAdoptable(inventory)).toThrow('nothing was changed')
  })

  it('refuses a pending row whose lane is not a string', async () => {
    await writeFile(join(box.instance, 'queue/pending/odd.json'), JSON.stringify({ name: 'odd', lane: 7 }))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems).toEqual([expect.stringContaining('odd names lane 7 but the adopted config has no lane 7')])
  })

  it('accepts a pending row that names a lane the config has, or names none', async () => {
    await writeFile(join(box.instance, 'queue/pending/routed.json'), JSON.stringify(task('routed', 'noon')))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.problems).toEqual([])
    expect(inventory.rows.find(row => row.id === 'routed')).toMatchObject({ lane: 'pending', status: 'pending' })
  })
})

describe('queue folders that are not lanes', () => {
  it('skips and lists an unconfigured folder with no tasks.json, such as queue/archive, which no lane dispatches', async () => {
    await mkdir(join(box.instance, 'queue/archive'), { recursive: true })
    await writeFile(join(box.instance, 'queue/archive/old-batch.json'), JSON.stringify([task('alpha', 'night'), task('gone', 'night', ['never-queued'])]))

    const inventory = await inventoryQueues(box.instance, lanes)

    expect(inventory.rows.some(row => row.path.startsWith('queue/archive'))).toBe(false)
    expect(inventory.skipped).toContainEqual({ path: 'queue/archive', files: 1 })
    expect(inventory.problems).toEqual([])
    expect(formatQueueInventory(inventory)).toContain('skipped queue/archive: not a lane (1 .json files)')
  })
})
