/**
 * Conflict row O, the failed-write half: a write that fails with `ENOSPC` is
 * held and retried, not lost (proposal 007, row O).
 *
 * The daemon is booted as `bin.ts` boots it, on a scratch instance, with its
 * real retry timer. FIXTURE EVIDENCE: no disk is filled; the writes to the run
 * log throw `ENOSPC` from the file handle instead.
 */

import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, vi } from 'vitest'

import { machineLocks } from '../../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { boot } from '../../src/main.js'

const disk = vi.hoisted(() => ({ full: false, refused: 0 }))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args)
    if (!String(args[0]).endsWith('log.jsonl')) return handle
    const write = handle.write.bind(handle) as (...a: unknown[]) => Promise<unknown>
    handle.write = (async (...writeArgs: unknown[]) => {
      if (!disk.full) return write(...writeArgs)
      // The disk empties again after the second refused write.
      disk.refused += 1
      if (disk.refused === 2) disk.full = false
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    }) as typeof handle.write
    return handle
  }
  return { ...actual, open }
})

it('keeps a row added while the disk is full, and writes it once space returns', async () => {
  const scratch = await fs.mkdtemp(join(tmpdir(), 'positronic-conflict-o-write-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await fs.mkdir(home)
  await fs.mkdir(folder)
  await fs.mkdir(control, { recursive: true })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift() ?? '', home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'disk-run'], { HOME: home, XDG_STATE_HOME: state },
    { locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }) })
  try {
    await fs.writeFile(join(control, 'add-a-film.json'), JSON.stringify({
      kind: 'add', runId: 'disk-run', origin: { kind: 'human', via: 'cli' },
      task: { id: 'a-film', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Work on a-film.' },
    }))
    disk.full = true
    await session.readInputs()

    expect(disk.refused).toBe(2)
    const kinds = (await session.log.events()).map((event) => event.kind)
    expect(kinds.filter((kind) => kind === 'queue.edited')).toHaveLength(1)
    expect(kinds.filter((kind) => kind === 'disk.full' || kind === 'disk.recovered')).toEqual(['disk.full', 'disk.recovered'])
  } finally {
    await session.close()
    await fs.rm(scratch, { recursive: true, force: true })
  }
}, 30_000)
