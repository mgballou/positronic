import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { scratchDaemon } from './support/scratch-daemon.js'

const bin = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))
const cli = (daemon: Awaited<ReturnType<typeof scratchDaemon>>, ...args: string[]) =>
  promisify(execFile)(process.execPath, ['--import', 'tsx', bin, ...args, '--folder', daemon.folder], {
    env: { ...process.env, HOME: join(daemon.scratch, 'home'), XDG_STATE_HOME: join(daemon.scratch, 'state') },
  })

it('puts a note in the lane wake once', async () => {
  const daemon = await scratchDaemon('note-wake')
  try {
    await expect(cli(daemon, 'note', 'skip', '--lane', 'typo')).rejects.toThrow()
    await cli(daemon, 'note', 'Site', 'first', '--lane', 'night')
    await daemon.session.readInputs()
    await daemon.session.readInputs()
    expect(daemon.sent.filter(text => text.includes('Site first'))).toHaveLength(1)
  } finally {
    await daemon.close()
  }
})

it('retries refused notes and lets only one simultaneous wake take an unscoped note', async () => {
  const daemon = await scratchDaemon('note-retry')
  try {
    const { leaveNote, withWakeNotes } = await import('../../../packages/runtime/src/notes.js')
    await leaveNote(daemon.scratch, 'day', 'day only')
    await leaveNote(daemon.scratch, null, 'either')
    const take = (lane: string) => withWakeNotes(daemon.scratch, lane, async texts => texts)
    await expect(withWakeNotes(daemon.scratch, 'night', async () => { throw new Error('offline') })).rejects.toThrow('offline')
    expect((await Promise.all([take('night'), take('night')])).flat()).toEqual(['either'])
    expect(await take('day')).toEqual(['day only'])
    expect(await take('day')).toEqual([])
  } finally {
    await daemon.close()
  }
})
