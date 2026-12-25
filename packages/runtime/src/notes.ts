import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { RecordUnreadable } from './errors.js'
import { recordFile } from './repository.js'

const notes = recordFile(z.strictObject({
  lane: z.string().min(1).nullable(),
  text: z.string().regex(/\S/),
  at: z.iso.datetime(),
}))

export async function leaveNote(state: string, lane: string | null, text: string): Promise<void> {
  await mkdir(join(state, 'notes', 'pending'), { recursive: true })
  const path = join(state, 'notes', 'pending', `${Date.now()}-${randomUUID()}.json`)
  if (!await notes.create(path, { lane, text, at: new Date().toISOString() })) throw new Error('Duplicate note')
}

// A lane must win the rename before sending, since two lanes can wake together.
// Keep the original record and return it to pending if the pane refuses the prompt.
export async function withWakeNotes<T>(
  state: string,
  lane: string,
  send: (texts: string[]) => Promise<T>,
  reportUnreadable?: (error: RecordUnreadable) => Promise<void>,
): Promise<T> {
  const pending = join(state, 'notes', 'pending')
  const archive = join(state, 'notes', 'archive')
  const files = await readdir(pending).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const claimed = new Map<string, string>()
  try {
    for (const file of files.sort()) {
      if (!file.endsWith('.json')) continue
      const path = join(pending, file)
      const note = await notes.read(path).catch(async (error: unknown) => {
        if (!(error instanceof RecordUnreadable)) throw error
        await reportUnreadable?.(error)
        return null
      })
      if (!note || (note.lane !== null && note.lane !== lane)) continue
      await mkdir(archive, { recursive: true })
      try {
        await rename(path, join(archive, file))
        claimed.set(file, note.text)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return await send([...claimed.values()])
  } catch (error) {
    await Promise.all([...claimed.keys()].map(file => rename(join(archive, file), join(pending, file))))
    throw error
  }
}
