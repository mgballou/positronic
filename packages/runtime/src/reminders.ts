/**
 * An instance's dated reminders: `reminders.md` in its folder, one line each, which a person may
 * read and edit. A line that is not blank, a `#` note or a reminder refuses the whole file, so a
 * slip in an edit is never a reminder lost. A change rewrites its own line and no other byte.
 */

import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

import { dayIn, formatReminder, parseReminder, ReminderSchema, reminderDue, reminderLateness } from '../../records/src/index.js'
import type { Reminder } from '../../records/src/index.js'
import { RecordRefused, RecordUnreadable } from './errors.js'
import { replaceFile } from './files.js'

export const REMINDERS_FILE = 'reminders.md'
const HEADER = '# Reminders: one line each, kept by `positronic remind`. A line that starts with # is a note.\n\n'

const READ_TIMEOUT_MS = 1_000
const WAKE_FILE_LIMIT = 1024 * 1024
const WAKE_TEXT_LIMIT = 8 * 1024

type Entry = { readonly at: number; readonly reminder: Reminder }

async function readWakeFile(handle: FileHandle, path: string, signal: AbortSignal): Promise<string> {
  const buffer = Buffer.alloc(WAKE_FILE_LIMIT + 1)
  let size = 0
  while (size < buffer.length) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, size, buffer.length - size)
    if (bytesRead === 0) return buffer.toString('utf8', 0, size)
    size += bytesRead
  }
  throw new RecordUnreadable(path, 'file exceeds the 1 MiB wake limit; use positronic remind list to inspect it')
}

async function readReminderFile(path: string, forWake: boolean): Promise<string | null> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new RecordUnreadable(path, 'read timed out')
      controller.abort(error)
      reject(error)
    }, READ_TIMEOUT_MS)
  })
  const read = async () => {
    // Inspect the opened object. Nonblocking open prevents a pipe swapped in at this path from hanging.
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      controller.signal.throwIfAborted()
      if (!(await handle.stat()).isFile()) throw new RecordUnreadable(path, 'not a regular file')
      controller.signal.throwIfAborted()
      return await (forWake ? readWakeFile(handle, path, controller.signal) : handle.readFile('utf8'))
    } finally {
      await handle.close()
    }
  }
  try {
    return await Promise.race([read(), deadline])
  } catch (error) {
    if (error instanceof RecordUnreadable) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    const reason = code === 'ELOOP' ? 'not a regular file (symbolic link)' : (error as Error).message
    throw new RecordUnreadable(path, reason, code)
  } finally {
    clearTimeout(timer)
  }
}

async function load(folder: string, forWake = false): Promise<{ path: string; parts: string[]; entries: Entry[] }> {
  const path = join(folder, REMINDERS_FILE)
  // Keep the separators in odd slots so an edit can preserve even mixed line endings.
  const parts = (await readReminderFile(path, forWake) ?? HEADER).split(/(\r\n|\r|\n)/)
  const entries: Entry[] = []
  const problems: string[] = []
  const seen = new Map<number, number>()
  parts.forEach((part, at) => {
    if (at % 2 !== 0) return
    const line = at / 2 + 1
    const text = part.trim()
    // A byte that is not UTF-8 reads as U+FFFD, and writing that back would lose it, even in a note.
    if (text.includes('\uFFFD')) return void problems.push(`line ${line}: not readable as UTF-8`)
    if (text === '' || text.startsWith('#')) return
    const reminder = parseReminder(text)
    if (typeof reminder === 'string') return void problems.push(`line ${line}: ${reminder}`)
    const first = seen.get(reminder.id)
    if (first !== undefined) return void problems.push(`line ${line}: id ${reminder.id} is already on line ${first}`)
    seen.set(reminder.id, line)
    entries.push({ at, reminder })
  })
  if (problems.length > 0) throw new RecordUnreadable(path, problems.join('\n'))
  return { path, parts, entries }
}

const checkedLine = (path: string, reminder: Reminder): string => {
  const parsed = ReminderSchema.safeParse(reminder)
  if (!parsed.success) throw new RecordRefused(path, parsed.error.issues.map((issue) => issue.message).join('; '))
  return formatReminder(parsed.data)
}

/** Every reminder, done ones included, in file order. */
export const readReminders = async (folder: string): Promise<readonly Reminder[]> =>
  (await load(folder)).entries.map((entry) => entry.reminder)

/** Add one under the next id. The caller holds the lock on the file. */
export async function addReminder(folder: string, fields: Omit<Reminder, 'id' | 'done'>): Promise<Reminder> {
  const { path, parts, entries } = await load(folder)
  const id = entries.reduce((highest, entry) => Math.max(highest, entry.reminder.id), 0) + 1
  const reminder: Reminder = { ...fields, id, done: false }
  const separator = parts.at(-2) ?? '\n'
  await replaceFile(path, parts.join('') + (parts.at(-1) === '' ? '' : separator) + checkedLine(path, reminder) + separator)
  return reminder
}

/** Replace reminder `id` with what `change` makes of it. The caller holds the lock on the file. */
export async function updateReminder(folder: string, id: number, change: (reminder: Reminder) => Reminder): Promise<Reminder> {
  const { path, parts, entries } = await load(folder)
  const entry = entries.find((value) => value.reminder.id === id)
  if (entry === undefined) throw new Error(`No reminder ${id} in ${path}`)
  const next = change(entry.reminder)
  parts[entry.at] = checkedLine(path, next)
  await replaceFile(path, parts.join(''))
  return next
}

/** Keep a UTF-8 prefix with room for an explicit omission notice. */
function boundedWarning(text: string): string {
  const bytes = Buffer.from(text.replaceAll('\0', '\uFFFD'))
  if (bytes.length <= WAKE_TEXT_LIMIT) return bytes.toString('utf8')
  const notice = '\nMore details omitted. Run positronic remind list for the full error.'
  const prefix = bytes.subarray(0, WAKE_TEXT_LIMIT - Buffer.byteLength(notice))
  return new TextDecoder('utf-8').decode(prefix, { stream: true }) + notice
}

/** A byte-bounded excerpt of due reminders or a warning, shared by all lane wakes. */
export async function wakeReminders(folder: string, zone: string, at: number): Promise<string> {
  try {
    const today = dayIn(zone, at)
    const due = (await load(folder, true)).entries.map(({ reminder }) => reminder)
      .filter((value) => !value.done && reminderDue(value) <= today)
      .sort((a, b) => reminderDue(a).localeCompare(reminderDue(b)))
    if (due.length === 0) return ''
    const heading = 'Reminders that are due. Tell the person about each one:\n'
    const flag = `--folder '${folder.replaceAll("'", "'\\''")}'`
    const instructions = `Each comes back at every wake until the person has it done (\`positronic remind done <id> ${flag}\`) `
      + `or puts it off (\`positronic remind snooze <id> <YYYY-MM-DD> ${flag}\`).`
    const notice = `Due reminders omitted. Run \`positronic remind list ${flag}\` for the full list.\n`
    let remaining = WAKE_TEXT_LIMIT - Buffer.byteLength(heading + instructions + notice)
    const lines: string[] = []
    for (const value of due) {
      const late = reminderLateness(value, today)
      const snoozed = value.snoozed === undefined ? '' : ` (snoozed from ${value.day})`
      const when = late === 'due today' ? `due today (${reminderDue(value)})${snoozed}` : `due ${reminderDue(value)}${snoozed}, ${late}`
      const line = `- ${value.id}, ${when}: ${value.text}\n`
      remaining -= Buffer.byteLength(line)
      if (remaining < 0) break
      lines.push(line)
    }
    return boundedWarning(heading + lines.join('') + (lines.length < due.length ? notice : '') + instructions)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return boundedWarning('The reminders could not be read, so this wake raises none. Tell the person, who can fix the file:\n' + detail)
  }
}
