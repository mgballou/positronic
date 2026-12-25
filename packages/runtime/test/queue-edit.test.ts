import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { QueueFileChanged, archiveQueueRow, writeQueueRows } from '../src/index.js'

let folder = ''
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'positronic-queue-edit-')) })
afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

const a = { name: 'a' }, b = { name: 'b' }
const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8')) as unknown

it.each([
  { shape: 'a list', before: [a, b], after: [b] },
  { shape: 'a tasks object with its other keys', before: { comment: 'mine', tasks: [a, b] }, after: { comment: 'mine', tasks: [b] } },
])('keeps the shape of $shape', async ({ before, after }) => {
  const path = join(folder, 'tasks.json')
  await writeFile(path, JSON.stringify(before))
  await writeQueueRows(path, [a, b], [b])
  expect(await json(path)).toEqual(after)
})

it('turns one bare pending row into a list', async () => {
  const path = join(folder, 'one.json')
  await writeFile(path, JSON.stringify(a))
  await writeQueueRows(path, [a], [b, a])
  expect(await json(path)).toEqual([b, a])
})

it('leaves a file alone that no longer holds the rows that were read', async () => {
  const path = join(folder, 'tasks.json')
  for (const now of [JSON.stringify([a, b, { name: 'c' }]), '[{', '']) {
    await writeFile(path, now)
    await expect(writeQueueRows(path, [a, b], [b])).rejects.toThrow(QueueFileChanged)
    expect(await readFile(path, 'utf8')).toBe(now)
  }
  await expect(writeQueueRows(path, null, [b])).rejects.toThrow(QueueFileChanged)
})

it('creates a lane folder for its first row', async () => {
  const path = join(folder, 'queue', 'night', 'tasks.json')
  await writeQueueRows(path, null, [a])
  expect(await json(path)).toEqual([a])
})

it('archives a dropped row and never over an earlier one', async () => {
  await mkdir(join(folder, 'queue'))
  expect(await archiveQueueRow(folder, 'a', a)).toBe('var/queue-archive/a.json')
  expect(await archiveQueueRow(folder, 'a', b)).toBe('var/queue-archive/1-a.json')
  expect(await archiveQueueRow(folder, '../x', b)).toBe('var/queue-archive/___x.json')
  expect(await json(join(folder, 'var/queue-archive/a.json'))).toEqual([a])
  expect(await json(join(folder, 'var/queue-archive/1-a.json'))).toEqual([b])
})
