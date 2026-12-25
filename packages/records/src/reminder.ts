import { z } from 'zod'

/**
 * One dated reminder, and the line a person reads and may edit in `reminders.md`:
 *
 *     - [ ] 3 2026-11-03 every month, snoozed to 2026-11-10: Send the invoice
 *
 * `day` is the day it falls on; a snooze moves only that one occurrence. `onDay` is written when a
 * month is too short for the day a repeat belongs on, so the 31st comes back after February.
 */

const utc = (day: string): Date => new Date(`${day}T00:00:00Z`)
const dayOf = (date: Date): string => date.toISOString().slice(0, 10)

export const isDay = (value: string): boolean =>
  /^2\d{3}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(utc(value).getTime()) && dayOf(utc(value)) === value

const DaySchema = z.string().refine(isDay, { error: (issue) => `${String(issue.input)} is not a day; write YYYY-MM-DD` })

export const REMINDER_REPEATS = ['day', 'week', 'month', 'year'] as const

export const ReminderSchema = z.strictObject({
  id: z.number().int().positive(),
  done: z.boolean(),
  day: DaySchema,
  every: z.enum(REMINDER_REPEATS).optional(),
  onDay: z.number().int().min(29).max(31).optional(),
  snoozed: DaySchema.optional(),
  text: z.string()
    .refine((text) => text !== '' && text === text.trim() && !/[\p{Cc}\u2028\u2029]/u.test(text), 'the words must be one line')
    .refine((text) => !text.includes('\uFFFD'), 'the words are not readable as UTF-8'),
}).superRefine((value, context) => {
  if (value.onDay !== undefined && value.every !== 'month' && value.every !== 'year') {
    context.addIssue({ code: 'custom', message: '"on day" goes only with every month or every year' })
  }
  if (value.snoozed !== undefined && value.snoozed <= value.day) {
    context.addIssue({ code: 'custom', message: `the snooze must be after ${value.day}` })
  }
})
export type Reminder = z.infer<typeof ReminderSchema>

const LINE = /^- \[([ xX])\] ([1-9]\d*) ([\d-]+)(?: every (day|week|month|year)(?: on day (\d+))?)?(?:, snoozed to ([\d-]+))?: (.*)$/

export const formatReminder = (value: Reminder): string => {
  const every = value.every === undefined ? '' : ` every ${value.every}${value.onDay === undefined ? '' : ` on day ${value.onDay}`}`
  const snoozed = value.snoozed === undefined ? '' : `, snoozed to ${value.snoozed}`
  return `- [${value.done ? 'x' : ' '}] ${value.id} ${value.day}${every}${snoozed}: ${value.text}`
}

/** The reminder on one line, or why the line is not one. */
export function parseReminder(line: string): Reminder | string {
  const match = LINE.exec(line.trim())
  if (match === null) return 'not a reminder; write "- [ ] <id> <YYYY-MM-DD>: <words>", or start a note with #'
  const [, box, id, day, every, onDay, snoozed, text] = match
  const parsed = ReminderSchema.safeParse({
    id: Number(id), done: box !== ' ', day, text: text!.trim(),
    ...(every === undefined ? {} : { every }),
    ...(onDay === undefined ? {} : { onDay: Number(onDay) }),
    ...(snoozed === undefined ? {} : { snoozed }),
  })
  return parsed.success ? parsed.data : parsed.error.issues.map((issue) => issue.message).join('; ')
}

/** The calendar day in `zone` at `at`. */
export function dayIn(zone: string, at: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at)
  const part = (type: string) => parts.find((value) => value.type === type)?.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

/** The day it is raised from: the snooze, or else its own day. */
export const reminderDue = (value: Reminder): string => value.snoozed ?? value.day

/** `due today`, `1 day late`, or `null` before its day. */
export function reminderLateness(value: Reminder, today: string): string | null {
  const days = Math.round((utc(today).getTime() - utc(reminderDue(value)).getTime()) / 86_400_000)
  if (days < 0) return null
  return days === 0 ? 'due today' : `${days} ${days === 1 ? 'day' : 'days'} late`
}

/** The `n`th occurrence after `value.day`. */
function occurrence({ day, every, onDay }: Reminder, n: number): string {
  const date = utc(day)
  if (every === 'day' || every === 'week') {
    date.setUTCDate(date.getUTCDate() + n * (every === 'week' ? 7 : 1))
    return dayOf(date)
  }
  const month = date.getUTCMonth() + n * (every === 'year' ? 12 : 1)
  const last = new Date(Date.UTC(date.getUTCFullYear(), month + 1, 0)).getUTCDate()
  return dayOf(new Date(Date.UTC(date.getUTCFullYear(), month, Math.min(onDay ?? date.getUTCDate(), last))))
}

/** Closed for good, or moved to its first repeat after both its own day and `today`. */
export function reminderDone(value: Reminder, today: string): Reminder {
  if (value.every === undefined) return { ...value, done: true }
  const { id, done, every, text, onDay } = value
  let n = 1
  while (occurrence(value, n) <= today) n += 1
  const day = occurrence(value, n)
  const anchor = onDay ?? Number(value.day.slice(8))
  const short = every !== 'day' && every !== 'week' && Number(day.slice(8)) !== anchor
  return { id, done, day, every, text, ...(short ? { onDay: anchor } : {}) }
}
