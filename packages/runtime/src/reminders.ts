/**
 * An instance's dated reminders: `reminders.md` in its folder, one line each, which a person may
 * read and edit. A line that is not blank, a `#` note or a reminder refuses the whole file, so a
 * slip in an edit is never a reminder lost. A change rewrites its own line and no other byte.
 */

import { join } from 'node:path'

import { dayIn, formatReminder, parseReminder, ReminderSchema, reminderDue, reminderLateness } from '../../records/src/index.js'
import type { Reminder } from '../../records/src/index.js'
import { RecordRefused, RecordUnreadable } from './errors.js'
import { readText, replaceFile } from './files.js'

export const REMINDERS_FILE = 'reminders.md'
const HEADER = '# Reminders: one line each, kept by `positronic remind`. A line that starts with # is a note.\n\n'

type Entry = { readonly at: number; readonly reminder: Reminder }

async function load(folder: string): Promise<{ path: string; lines: string[]; entries: Entry[] }> {
  const path = join(folder, REMINDERS_FILE)
  const lines = (await readText(path) ?? HEADER).split('\n')
  const entries: Entry[] = []
  const problems: string[] = []
  const seen = new Map<number, number>()
  lines.forEach((line, at) => {
    const text = line.trim()
    // A byte that is not UTF-8 reads as U+FFFD, and writing that back would lose it, even in a note.
    if (text.includes('\uFFFD')) return void problems.push(`line ${at + 1}: not readable as UTF-8`)
    if (text === '' || text.startsWith('#')) return
    const reminder = parseReminder(text)
    if (typeof reminder === 'string') return void problems.push(`line ${at + 1}: ${reminder}`)
    const first = seen.get(reminder.id)
    if (first !== undefined) return void problems.push(`line ${at + 1}: id ${reminder.id} is already on line ${first}`)
    seen.set(reminder.id, at + 1)
    entries.push({ at, reminder })
  })
  if (problems.length > 0) throw new RecordUnreadable(path, problems.join('\n'))
  return { path, lines, entries }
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
  const { path, lines, entries } = await load(folder)
  const reminder: Reminder = { ...fields, id: Math.max(0, ...entries.map((entry) => entry.reminder.id)) + 1, done: false }
  const text = lines.join('\n')
  await replaceFile(path, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${checkedLine(path, reminder)}\n`)
  return reminder
}

/** Replace reminder `id` with what `change` makes of it. The caller holds the lock on the file. */
export async function updateReminder(folder: string, id: number, change: (reminder: Reminder) => Reminder): Promise<Reminder> {
  const { path, lines, entries } = await load(folder)
  const entry = entries.find((value) => value.reminder.id === id)
  if (entry === undefined) throw new Error(`No reminder ${id} in ${path}`)
  const next = change(entry.reminder)
  lines[entry.at] = `${checkedLine(path, next)}${lines[entry.at]!.endsWith('\r') ? '\r' : ''}`
  await replaceFile(path, lines.join('\n'))
  return next
}

/**
 * What a lane's wake says about reminders: each one due by today in `zone`, and how late it is.
 * Empty when none is due. A file that cannot be read is said here and never stops the wake.
 */
export async function wakeReminders(folder: string, zone: string, at: number): Promise<string> {
  try {
    const today = dayIn(zone, at)
    const due = (await readReminders(folder))
      .filter((value) => !value.done && reminderDue(value) <= today)
      .sort((a, b) => reminderDue(a).localeCompare(reminderDue(b)))
    if (due.length === 0) return ''
    const lines = due.map((value) => {
      const late = reminderLateness(value, today)
      const snoozed = value.snoozed === undefined ? '' : ` (snoozed from ${value.day})`
      const when = late === 'due today' ? `due today (${reminderDue(value)})${snoozed}` : `due ${reminderDue(value)}${snoozed}, ${late}`
      return `- ${value.id}, ${when}: ${value.text}`
    })
    const flag = `--folder '${folder.replaceAll("'", "'\\''")}'`
    return `Reminders that are due. Tell the person about each one:\n${lines.join('\n')}\n`
      + `Each comes back at every wake until the person has it done (\`positronic remind done <id> ${flag}\`) `
      + `or puts it off (\`positronic remind snooze <id> <YYYY-MM-DD> ${flag}\`).`
  } catch (error) {
    return `The reminders could not be read, so this wake raises none. Tell the person, who can fix the file:\n${error instanceof Error ? error.message : String(error)}`
  }
}
