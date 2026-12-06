import type { Lane } from './install-config.js'

function atTime(day: Date, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number)
  const date = new Date(day)
  date.setHours(hours!, minutes!, 0, 0)
  return date
}

export function laneWindow(lane: Lane, lanes: readonly Lane[], now: Date): { start: Date; end: Date; run: boolean } {
  const start = atTime(now, lane.at)
  if (start > now) start.setDate(start.getDate() - 1)
  const next = lanes.filter(value => value.on).map(value => {
    const date = atTime(start, value.at)
    if (date <= start) date.setDate(date.getDate() + 1)
    return date
  }).sort((a, b) => a.getTime() - b.getTime())[0]
  let end = next ?? new Date(start.getTime() + 86400000)
  if (lane.until) {
    const until = atTime(start, lane.until)
    if (until <= start) until.setDate(until.getDate() + 1)
    if (until < end) end = until
  }
  const onTime = now.getTime() === start.getTime()
  return { start, end, run: lane.on && (onTime || end.getTime() - now.getTime() >= 7200000) }
}
