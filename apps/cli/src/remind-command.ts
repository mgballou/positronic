/** `positronic remind`: dated reminders in the instance's `reminders.md`, raised in each lane's wake. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { REMINDER_REPEATS, dayIn, isDay, reminderDone, reminderDue, reminderLateness } from '@positronic/records'
import type { Reminder } from '@positronic/records'
import { REMINDERS_FILE, addReminder, readReminders, updateReminder } from '@positronic/runtime'

import type { Env, Result } from './control.js'
import { readConfig } from './install-config.js'
import { hostZone } from './schedule-parse.js'
import { invokedCommand, shellQuote } from './command.js'
import { commandUsage } from './help.js'

const usage = commandUsage('remind') + '\n'
const LOCK_WAIT_MS = 5_000

class Usage extends Error {}

const repeat = (value: Reminder): string => value.every === undefined ? '' : `every ${value.every}`

function parseId(value: string | undefined, folder: string): number {
  if (value === undefined || !/^#?[1-9]\d*$/.test(value)) throw new Usage(`name the reminder by its id from ${invokedCommand(`remind list --folder ${shellQuote(resolve(folder))}`)}`)
  return Number(value.replace('#', ''))
}

function parseDay(value: string | undefined): string {
  if (value === undefined || !isDay(value)) throw new Usage(`${value ?? 'the date'} is not a day; write YYYY-MM-DD`)
  return value
}

/** `every month Send the invoice` is a repeat and its words. */
function parseWords(rest: readonly string[]): Pick<Reminder, 'every' | 'text'> {
  const text = rest.join(' ').replace(/\s+/g, ' ').trim()
  const match = new RegExp(`^every (${REMINDER_REPEATS.join('|')}):?(?: (.*))?$`, 'i').exec(text)
  const words = match === null ? text : match[2] ?? ''
  if (words === '') throw new Usage('say what to be reminded of')
  return match === null ? { text } : { every: match[1]!.toLowerCase() as NonNullable<Reminder['every']>, text: words }
}

function list(reminders: readonly Reminder[], today: string): string {
  const open = reminders.filter((value) => !value.done).sort((a, b) => reminderDue(a).localeCompare(reminderDue(b)))
  if (open.length === 0) return 'No open reminders.\n'
  return open.map((value) => {
    const late = reminderLateness(value, today)
    return `${value.id}  ${reminderDue(value)}${value.every === undefined ? '' : `  ${repeat(value)}`}: ${value.text}${late === null ? '' : ` (${late})`}\n`
  }).join('')
}

/** What one command does to the file, checked against the command line before the file is opened. */
function action(verb: string | undefined, rest: readonly string[], today: string, configFolder: string): (folder: string) => Promise<string> {
  if (verb === 'list' && rest.length === 0) return async (folder) => list(await readReminders(folder), today)
  if (verb === 'add') {
    const fields = { day: parseDay(rest[0]), ...parseWords(rest.slice(1)) }
    return async (folder) => {
      const added = await addReminder(folder, fields)
      return `Reminder ${added.id} added for ${added.day}${added.every === undefined ? '' : `, ${repeat(added)}`}: ${added.text}\n`
    }
  }
  if (verb === 'done' && rest.length === 1) {
    const id = parseId(rest[0], configFolder)
    return async (folder) => {
      const next = await updateReminder(folder, id, (value) => {
        if (value.done) return value
        const due = reminderDue(value)
        if (value.every !== undefined && due > today) {
          throw new Error('Reminder ' + id + ' repeats and is next due on ' + due + '; complete it on or after that day')
        }
        return reminderDone(value, today)
      })
      return `Reminder ${id} done${next.done ? '' : `; next on ${next.day}`}: ${next.text}\n`
    }
  }
  if (verb === 'snooze' && rest.length === 2) {
    const id = parseId(rest[0], configFolder), day = parseDay(rest[1])
    if (day < today) throw new Usage(`${day} has passed; today is ${today}`)
    return async (folder) => {
      const next = await updateReminder(folder, id, (value) => {
        if (value.done) throw new Error(`Reminder ${id} is done; add a new one`)
        return { ...value, snoozed: day }
      })
      return `Reminder ${id} snoozed to ${day}: ${next.text}\n`
    }
  }
  throw new Usage('')
}

export async function remindCommand(argv: readonly string[], env: Env = process.env, now: () => number = Date.now): Promise<Result> {
  let folder: string, act: (folder: string) => Promise<string>
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { folder: { type: 'string' } } })
    folder = values.folder ?? process.cwd()
    act = action(positionals[0], positionals.slice(1), dayIn(hostZone(env), now()), folder)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    return { code: 2, stdout: '', stderr: `${why === '' ? '' : `${why}\n`}${usage}` }
  }
  try {
    const config = await readConfig(folder)
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, env['HOME'] ?? homedir()) })
    // Two writers that read the same file would each write back the other's line as missing.
    const taken = await locks.acquire({ kind: 'resource', resource: `reminders-${config.name}` }, { wait: LOCK_WAIT_MS })
    if (taken.kind === 'busy') throw new Error(`${join(resolve(config.folder), REMINDERS_FILE)} is being changed by pid ${taken.holder.pid}; run the command again`)
    try {
      return { code: 0, stdout: await act(config.folder), stderr: '' }
    } finally {
      await taken.lock.release()
    }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` }
  }
}
