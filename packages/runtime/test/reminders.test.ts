import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { dayIn, formatReminder, parseReminder, reminderDone } from '../../records/src/index.js'
import { addReminder, readReminders, updateReminder, wakeReminders } from '../src/reminders.js'

let folder = ''
const file = () => join(folder, 'reminders.md')
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'positronic-reminders-')) })
afterEach(() => rm(folder, { recursive: true, force: true }))

const UTC = (day: string, time = '12:00') => Date.parse(`${day}T${time}:00Z`)
const reminder = (line: string) => {
  const parsed = parseReminder(line)
  if (typeof parsed === 'string') throw new Error(parsed)
  return parsed
}

describe('a reminder line', () => {
  it.each([
    '- [ ] 1 2026-11-03: Renew the certificate',
    '- [x] 2 2026-11-03: Paid: twice',
    '- [ ] 3 2026-11-03 every month: Send the invoice',
    '- [ ] 4 2027-02-28 every month on day 31: Close the books',
    '- [ ] 5 2026-11-03 every year, snoozed to 2026-11-10: every month is a word here',
  ])('reads and writes %s unchanged', (line) => expect(formatReminder(reminder(line))).toBe(line))

  it.each([
    ['Renew the certificate', 'not a reminder'],
    ['- [ ] 2026-11-03: no id', 'not a reminder'],
    ['- [ ] 1 2026-02-30: no such day', '2026-02-30 is not a day'],
    ['- [ ] 1 2026-11-03, snoozed to 2026-11-02: backwards', 'after'],
    ['- [ ] 1 2026-11-03 every week on day 31: no', 'on day'],
    ['- [ ] 1 2026-11-03: half \uFFFD', 'UTF-8'],
  ])('refuses %s', (line, why) => expect(parseReminder(line)).toContain(why))
})

describe('closing a reminder', () => {
  it.each([
    ['- [ ] 1 2026-11-03: a', '2026-11-05', '- [x] 1 2026-11-03: a'],
    ['- [ ] 1 2026-11-03 every day: a', '2026-11-05', '- [ ] 1 2026-11-06 every day: a'],
    ['- [ ] 1 2026-11-03 every week: a', '2026-11-03', '- [ ] 1 2026-11-10 every week: a'],
    // Late by more than a repeat: the next one is still ahead of today.
    ['- [ ] 1 2026-08-03 every month: a', '2026-11-05', '- [ ] 1 2026-12-03 every month: a'],
    // Early: it still moves past the one that was closed.
    ['- [ ] 1 2026-11-03 every month: a', '2026-10-20', '- [ ] 1 2026-12-03 every month: a'],
    // A snooze moves one occurrence, not the ones after it.
    ['- [ ] 1 2026-11-03 every month, snoozed to 2026-11-10: a', '2026-11-10', '- [ ] 1 2026-12-03 every month: a'],
    // The 31st is kept through a short month.
    ['- [ ] 1 2027-01-31 every month: a', '2027-01-31', '- [ ] 1 2027-02-28 every month on day 31: a'],
    ['- [ ] 1 2027-02-28 every month on day 31: a', '2027-02-28', '- [ ] 1 2027-03-31 every month: a'],
    ['- [ ] 1 2028-02-29 every year: a', '2028-02-29', '- [ ] 1 2029-02-28 every year on day 29: a'],
  ])('%s on %s', (line, today, after) => expect(formatReminder(reminderDone(reminder(line), today))).toBe(after))
})

describe('the reminders file', () => {
  it('keeps every other byte when one line changes', async () => {
    const before = '# Mine\r\n\r\n- [ ] 7 2026-11-03: Renew\r\n#  a note \r\n- [X] 2 2026-01-01: Old'
    await writeFile(file(), before)
    await updateReminder(folder, 7, (value) => ({ ...value, snoozed: '2026-11-09' }))
    expect(await readFile(file(), 'utf8')).toBe(before.replace('03: Renew', '03, snoozed to 2026-11-09: Renew'))
    expect(await addReminder(folder, { day: '2026-12-01', text: 'New' })).toMatchObject({ id: 8 })
    expect(await readFile(file(), 'utf8')).toMatch(/2026-01-01: Old\r?\n- \[ \] 8 2026-12-01: New\r?\n$/)
  })

  it('refuses a bad file with each line named, and leaves it as it was', async () => {
    const before = '# Mine\n- [ ] 1 2026-11-03: Renew\n2026-12-01 forgot the box\n- [ ] 1 2026-11-04: Same id\n'
    await writeFile(file(), before)
    const change = () => updateReminder(folder, 1, (value) => ({ ...value, done: true }))
    for (const act of [() => readReminders(folder), () => addReminder(folder, { day: '2026-12-01', text: 'New' }), change]) {
      await expect(act()).rejects.toThrow(/line 3: not a reminder.*line 4: id 1 is already on line 2/s)
    }
    expect(await readFile(file(), 'utf8')).toBe(before)
  })

  it('refuses words that would not read back as one line', async () => {
    await expect(addReminder(folder, { day: '2026-12-01', text: 'one\n- [ ] 9 2026-01-01: two' })).rejects.toThrow('one line')
    await expect(readFile(file())).rejects.toThrow('ENOENT')
  })
})

describe('the wake text', () => {
  it('is empty with no file and before the day, then says how late each one is until it is done', async () => {
    expect(await wakeReminders(folder, 'UTC', UTC('2026-11-03'))).toBe('')
    await addReminder(folder, { day: '2026-11-03', text: 'Renew the {governs} certificate' })
    await addReminder(folder, { day: '2026-11-04', text: 'Second' })
    expect(await wakeReminders(folder, 'UTC', UTC('2026-11-02'))).toBe('')
    const onTheDay = await wakeReminders(folder, 'UTC', UTC('2026-11-03'))
    expect(onTheDay).toContain('- 1, due today (2026-11-03): Renew the {governs} certificate')
    expect(onTheDay).not.toContain('Second')
    const later = await wakeReminders(folder, 'UTC', UTC('2026-11-05'))
    expect(later).toContain('- 1, due 2026-11-03, 2 days late: Renew')
    expect(later).toContain('- 2, due 2026-11-04, 1 day late: Second')
    await updateReminder(folder, 1, (value) => ({ ...value, done: true }))
    await updateReminder(folder, 2, (value) => ({ ...value, snoozed: '2026-11-06' }))
    expect(await wakeReminders(folder, 'UTC', UTC('2026-11-05'))).toBe('')
    expect(await wakeReminders(folder, 'UTC', UTC('2026-11-07'))).toContain('- 2, due 2026-11-06 (snoozed from 2026-11-04), 1 day late: Second')
  })

  it('counts days in the zone it is given', async () => {
    await addReminder(folder, { day: '2026-11-03', text: 'Renew' })
    const at = UTC('2026-11-03', '03:00')
    expect([dayIn('America/New_York', at), dayIn('Asia/Tokyo', at)]).toEqual(['2026-11-02', '2026-11-03'])
    expect(await wakeReminders(folder, 'America/New_York', at)).toBe('')
    expect(await wakeReminders(folder, 'Asia/Tokyo', at)).toContain('due today')
  })

  it('says a bad file is bad instead of stopping the wake', async () => {
    await writeFile(file(), 'soon: Renew\n')
    expect(await wakeReminders(folder, 'UTC', UTC('2026-11-03'))).toMatch(/could not be read.*line 1: not a reminder/s)
  })
})
