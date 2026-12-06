import type { WeeklySchedule } from '../../records/src/index.js'
import type { Occurrence } from './weekly-files.js'
import { clockSeconds } from '../../records/src/index.js'

function wall(at: number, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at))
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`
}

/** Resolve civil time explicitly: first occurrence on fall-back, absent on spring-forward. */
function epoch(date: string, seconds: number, zone: string): number | null {
  const guess = Date.parse(`${date}T00:00:00Z`) + seconds * 1000
  const target = new Date(guess).toISOString().slice(0, 19)
  for (let offset = 14 * 60; offset >= -14 * 60; offset -= 15) {
    const candidate = guess - offset * 60_000
    if (wall(candidate, zone) === target) return candidate
  }
  return null
}

/** Include yesterday's overnight window and two weeks of rollover destinations. */
export function occurrences(template: WeeklySchedule, now: number): Occurrence[] {
  const localDate = wall(now, template.zone).slice(0, 10)
  const midnight = Date.parse(`${localDate}T00:00:00Z`)
  const result: Occurrence[] = []
  for (let day = -1; day <= 14; day++) {
    const date = new Date(midnight + day * 86400_000)
    const dateKey = date.toISOString().slice(0, 10)
    for (const run of template.runs.filter(run => run.days.includes(date.getUTCDay()))) {
      const at = clockSeconds(run.at), until = clockSeconds(run.until)
      const start = epoch(dateKey, at, template.zone)
      const end = epoch(dateKey, until + (until <= at ? 86400 : 0), template.zone)
      if (start === null || end === null) continue
      result.push({ key: `${dateKey}-${run.id}`, title: run.title, start, end, workTypes: run.workTypes,
        ...(run.capsException === undefined ? {} : { capsException: run.capsException }) })
    }
  }
  return result.sort((a, b) => a.start - b.start)
}
