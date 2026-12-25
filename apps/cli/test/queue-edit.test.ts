import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { orderWith } from '@positronic/deciding'

import { checkLaneFiles } from '../src/adopt-queues.js'
import { questions, readConfig, writeConfig } from '../src/install-config.js'
import { queueEditCommand } from '../src/queue-edit-command.js'
import { nextTime, runUntilCommand } from '../src/run-until-command.js'

/** No run is open here: these edits touch only the files the lane's next run reads. */
const box = { root: '', folder: '', work: '' }
const env = () => ({ HOME: join(box.root, 'home'), XDG_STATE_HOME: join(box.root, 'state') })
const at = (path: string) => join(box.folder, 'queue', path)

const row = (name: string, extra: Record<string, unknown> = {}) => ({
  name, brief: `Do ${name}.`, cwd: box.work, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
  agent: { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high' }, ...extra,
})
const waitsFor = (...tasks: string[]) => ({ preconditions: [{ kind: 'after', tasks }] })
const put = async (path: string, value: unknown) => {
  await mkdir(join(at(path), '..'), { recursive: true })
  await writeFile(at(path), JSON.stringify(value))
}
type Row = { readonly name: string; readonly hold?: boolean; readonly lane?: string }
const held = async (path: string): Promise<Row[]> => {
  const value = JSON.parse(await readFile(at(path), 'utf8')) as Row[] | { tasks: Row[] }
  return Array.isArray(value) ? value : value.tasks
}
const names = async (path: string) => (await held(path)).map((each) => each.name)
const queue = (...args: string[]) => queueEditCommand([...args, '--folder', box.folder], { env: env(), cwd: box.root })
const added = (value: unknown, ...args: string[]) => queueEditCommand(['add', '-', ...args, '--folder', box.folder], { env: env(), cwd: box.root, stdin: async () => JSON.stringify(value) })

beforeEach(async () => {
  box.root = await realpath(await mkdtemp(join(tmpdir(), 'positronic-queue-edit-')))
  box.folder = join(box.root, 'instance'); box.work = join(box.root, 'work')
  await Promise.all([join(box.root, 'home'), box.folder, box.work].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', box.folder, 'claude', 'claude', 'night@22:00-06:00,day@09:00-17:00']
  await writeConfig(await questions(async () => answers.shift()!, env().HOME))
  await put('night/tasks.json', { comment: 'kept', tasks: [row('one'), row('two'), row('three')] })
})
afterEach(async () => { await rm(box.root, { recursive: true, force: true }) })

it('moves a row within its file and keeps the rest of the file', async () => {
  expect(await queue('move', 'three', '--top')).toMatchObject({ code: 0, stderr: '' })
  expect(await names('night/tasks.json')).toEqual(['three', 'one', 'two'])
  expect(JSON.parse(await readFile(at('night/tasks.json'), 'utf8'))).toMatchObject({ comment: 'kept' })
  await queue('move', 'three', '--after', 'one')
  expect(await names('night/tasks.json')).toEqual(['one', 'three', 'two'])
  await queue('move', 'one', '--bottom')
  expect(await names('night/tasks.json')).toEqual(['three', 'two', 'one'])
})

it('moves a row between files of the lane, and names the lane of one put into the shared folder', async () => {
  await put('night/zz.json', [row('four')])
  await put('pending/any.json', [row('loose')])
  expect(await queue('move', 'four', '--before', 'two')).toMatchObject({ code: 0, stderr: '' })
  expect(await names('night/tasks.json')).toEqual(['one', 'four', 'two', 'three'])
  expect(await names('night/zz.json')).toEqual([])
  expect(await queue('move', 'one', '--after', 'loose')).toMatchObject({ code: 0, stderr: '' })
  expect((await held('pending/any.json')).map(({ name, lane }) => [name, lane])).toEqual([['loose', undefined], ['one', 'night']])
  expect((await queue('move', 'loose', '--top')).stderr).toContain('names no lane; name one with --lane')
})

it('adds a checked row to any lane, and refuses one the loader would refuse', async () => {
  expect(await added(row('four'), '--lane', 'night', '--top')).toMatchObject({ code: 0, stderr: '' })
  expect(await names('night/tasks.json')).toEqual(['four', 'one', 'two', 'three'])
  expect(await added([row('noon')], '--lane', 'day')).toMatchObject({ code: 0, stderr: '' })
  expect(await names('day/tasks.json')).toEqual(['noon'])

  const before = await readFile(at('night/tasks.json'), 'utf8')
  const refused = [
    await added(row('gone', { cwd: null }), '--lane', 'night'),
    await added(row('other', { agent: { kind: 'no-such-harness' } }), '--lane', 'night'),
    await added(row('one'), '--lane', 'day'),
    await added(row('five')),
    await added(row('five'), '--lane', 'dusk'),
    await added(row('five', { lane: 'day' }), '--lane', 'night'),
  ]
  expect(refused.map((result) => result.code)).toEqual([1, 1, 1, 1, 1, 1])
  expect(refused.map((result) => result.stderr)).toEqual([
    expect.stringContaining('cwd'), expect.stringContaining('agent'), expect.stringContaining('one is already queued at queue/night/tasks.json#2'),
    expect.stringContaining('name the lane with --lane: night, day'), expect.stringContaining('nova has no lane dusk'), expect.stringContaining('five names lane day, not night'),
  ])
  expect(await readFile(at('night/tasks.json'), 'utf8')).toBe(before)
})

it('refuses a row whose wait can never end', async () => {
  const result = await added(row('five', waitsFor('five')), '--lane', 'night')
  expect(result).toMatchObject({ code: 1 })
  expect(result.stderr).toContain('the run would refuse it')
  expect(await names('night/tasks.json')).toEqual(['one', 'two', 'three'])
})

it('holds a row where it stands and releases it', async () => {
  expect(await queue('hold', 'two')).toMatchObject({ code: 0, stderr: '' })
  expect((await held('night/tasks.json')).map(({ name, hold }) => [name, hold])).toEqual([['one', undefined], ['two', true], ['three', undefined]])
  expect((await queue('list', '--lane', 'night')).stdout).toContain('2. two  held  queue/night/tasks.json#2')
  expect(await queue('hold', 'two')).toMatchObject({ code: 0, stdout: 'two is already held.\n' })
  expect(await queue('release', 'two')).toMatchObject({ code: 0, stderr: '' })
  expect((await held('night/tasks.json'))[1]).toEqual(row('two'))
})

it('archives a dropped row, and names the rows that wait for it unless told', async () => {
  await put('night/zz.json', [row('four', waitsFor('two'))])
  const refused = await queue('drop', 'two')
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain('these wait for two and could never start: four')
  expect(await names('night/tasks.json')).toEqual(['one', 'two', 'three'])
  expect(await readdir(box.folder)).not.toContain('var')

  const dropped = await queue('drop', 'two', '--force')
  expect(dropped.code).toBe(0)
  expect(dropped.stdout).toContain('Its row is kept at var/queue-archive/two.json')
  expect(dropped.stdout).toContain('These still wait for it and cannot start: four')
  expect(await names('night/tasks.json')).toEqual(['one', 'three'])
  expect(await held('../var/queue-archive/two.json')).toEqual([row('two')])
  // An archived row goes back as it is.
  expect(await queue('add', at('../var/queue-archive/two.json'), '--lane', 'night')).toMatchObject({ code: 0, stderr: '' })
  await queue('drop', 'two', '--force')
  expect((await readdir(at('../var/queue-archive'))).sort()).toEqual(['1-two.json', 'two.json'])
})

it('drops a row the loader refuses, but not while a file it cannot read may hold one that waits', async () => {
  await put('night/zz.json', [row('bad', { cwd: null })])
  await writeFile(at('night/broken.json'), '{ not json')
  expect((await queue('drop', 'bad')).stderr).toContain('queue/night/broken.json could not be read')
  await rm(at('night/broken.json'))
  expect((await queue('list')).stdout).toContain('4. bad  refused: ')
  expect(await queue('drop', 'bad')).toMatchObject({ code: 0, stderr: '' })
  expect(await names('night/zz.json')).toEqual([])
})

it('says what is wrong with a command line, and writes nothing', async () => {
  for (const args of [[], ['shuffle'], ['move', 'one'], ['move', 'one', '--top', '--bottom'], ['drop'], ['hold', 'one', '--force'], ['list', 'one']]) {
    const result = await queue(...args)
    expect(result.code, args.join(' ')).toBe(2)
    expect(result.stderr).toContain('usage: positronic queue list')
  }
  expect((await queue('drop', 'nobody')).stderr).toBe('queue drop: nobody is in no queue file\n')
})

it('puts a moved row ahead of the next row that still waits', () => {
  const waiting = new Set(['b', 'c', 'd'])
  expect(orderWith(['a', 'b', 'c', 'd'], waiting, 'd', ['a', 'b', 'c'], true)).toEqual(['a', 'd', 'b', 'c'])
  expect(orderWith(['a', 'b', 'c', 'd'], waiting, 'd', ['a', 'c'], false)).toEqual(['a', 'b', 'd', 'c'])
  expect(orderWith(['a', 'b', 'c', 'd'], waiting, 'b', [], false)).toEqual(['a', 'c', 'd', 'b'])
})

it('takes the next time a clock shows, and needs a live run to end', async () => {
  const evening = new Date(2026, 0, 14, 21, 0).getTime()
  expect(nextTime('05:30', evening)).toEqual(new Date(2026, 0, 15, 5, 30))
  expect(nextTime('23:00', evening)).toEqual(new Date(2026, 0, 14, 23, 0))
  for (const bad of ['5', '24:00', '05:60', 'five']) expect(nextTime(bad, evening)).toBeNull()
  const until = (...args: string[]) => runUntilCommand([...args, '--folder', box.folder], { env: env(), cwd: box.root })
  expect(await until('05:30')).toMatchObject({ code: 1, stderr: 'run until: no run of nova is live, so there is nothing to end\n' })
  expect(await until('soon')).toMatchObject({ code: 2 })
})

it.each(['night/held.json', 'pending/held.json'])('refuses to release a held row with a cycle from %s', async (path) => {
  await put(path, [row('loose', { hold: true, ...waitsFor('loose') })])
  expect(await queue('release', 'loose')).toMatchObject({ code: 1, stderr: expect.stringContaining('the run would refuse it') })
  expect(await held(path)).toMatchObject([{ name: 'loose', hold: true }])
})

it('moves an unassigned pending row to the explicitly named lane', async () => {
  await put('pending/loose.json', row('loose'))
  expect(await queue('move', 'loose', '--lane', 'night', '--top')).toMatchObject({ code: 0, stderr: '' })
  expect(await names('night/tasks.json')).toEqual(['loose', 'one', 'two', 'three'])
  expect(await names('pending/loose.json')).toEqual([])
})

it('moves to the bottom after rows assigned to the lane in pending', async () => {
  await put('pending/loose.json', row('loose', { lane: 'night' }))
  expect(await queue('move', 'one', '--bottom')).toMatchObject({ code: 0, stderr: '' })
  const listed = (await queue('list', '--lane', 'night')).stdout
  expect([...listed.matchAll(/^  \d+\. (\S+)/gm)].map((match) => match[1])).toEqual(['two', 'three', 'loose', 'one'])
})

it('keeps dropped rows out of a configured archive lane', async () => {
  const answers = ['nova', box.folder, 'claude', 'claude', 'night@22:00-06:00,archive@09:00-17:00']
  await writeConfig(await questions(async () => answers.shift()!, env().HOME))
  await put('archive/tasks.json', [row('filing')])
  expect(await queue('drop', 'two')).toMatchObject({ code: 0 })
  const listed = (await queue('list', '--lane', 'archive')).stdout
  expect(listed).toContain('filing  waiting')
  expect(listed).not.toContain('two  waiting')
})

it('checks an edited row against the lane shares, and lets a move choose which row they admit', async () => {
  const config = await readConfig(box.folder)
  Object.assign(config.lanes.find((lane) => lane.name === 'night')!, { share: { site: 50 } })
  await writeConfig(config)
  await put('night/tasks.json', [row('one', { project: 'site' }), row('two', { project: 'docs' })])
  expect((await added(row('three', { project: 'site' }), '--lane', 'night')).stderr).toContain('project site exceeds its 50% row share')
  expect(await names('night/tasks.json')).toEqual(['one', 'two'])
  await put('night/zz.json', [row('three', { project: 'site' })])
  expect((await queue('list', '--lane', 'night')).stdout).toContain('three  refused: project site exceeds its 50% row share')
  expect(await queue('move', 'three', '--top')).toMatchObject({ code: 0, stderr: '' })
  expect((await queue('list', '--lane', 'night')).stdout).toContain('one  refused: project site')
})

it('counts no row a run never reads toward a lane share', () => {
  const lane = { name: 'night', at: '22:00', on: true, share: { site: 50 } }
  const files = [{ path: 'queue/night/tasks.json', items: [row('retried', { project: 'site' }), row('one', { project: 'site' }), row('two', { project: 'docs' })] }]
  const check = (reads?: (item: unknown) => boolean) => [...checkLaneFiles([{ lane: 'night', files }], lane, box.folder, box.root, new Map(), new Map(), [], reads).values()]
    .flatMap((result) => 'why' in result ? [result.id] : [])
  expect(check()).toEqual(['one'])
  expect(check((item) => (item as Row).name !== 'retried')).toEqual([])
})
