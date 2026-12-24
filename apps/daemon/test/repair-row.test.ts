import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { readText } from '../../../packages/runtime/src/index.js'
import { mapAdoptedRow } from '../../cli/src/adopted-row.js'
import { fileRepair, repairFor } from '../src/repair-row.js'

it('files one loadable repair per run, repository and base even when callers race', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'repair-'))
  try {
    const repair = repairFor('run', 'o/r', 'main')
    const task = { cwd: folder, lock: 'shared', minutes: 300000, budget: 2 } as never
    await Promise.all([1, 2].map(() => fileRepair(folder, 'night', repair, task)))
    const lane = join(folder, 'queue', 'night')
    expect(await readdir(lane)).toEqual([repair.id + '.json'])
    const [raw] = JSON.parse((await readText(join(lane, repair.id + '.json')))!)
    expect(mapAdoptedRow(raw, { folder: join(folder, 'instance'), home: folder, done: new Set() })).toMatchObject({
      row: { id: repair.id, cwd: folder, workKind: 'code', lock: 'shared', minutes: 5, brief: expect.stringContaining(repair.branch) },
    })
    expect(repairFor('run', 'o/s', 'main').id).not.toBe(repair.id)
    expect(repairFor('run', 'o/r', 'release').id).not.toBe(repair.id)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
