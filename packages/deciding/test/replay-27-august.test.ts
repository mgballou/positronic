/**
 * The replay. It takes the window readings the midnight run of 27 August
 * actually took, at the moment it refused everything, and asks the old rule and
 * the new one what each would have started.
 *
 * The old rule is one line — `budget ≤ freeRoom` — so it is written out here
 * rather than kept alive behind a flag. The point of the file is that the two
 * disagree, on the real numbers, at the real time.
 */
import { describe, expect, it } from 'vitest'

import type { When } from '../src/commitment.js'
import { freeRoom, payingWindow, runnable } from '../src/commitment.js'
import { headroom } from '../src/headroom.js'
import {
  costPerPoint,
  dollars,
  duration,
  instant,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { WindowReading } from '../src/window.js'
import { AUGUST_27_AT_0103 } from './fixtures/august-27-at-0103.js'

/** `budget.dollarsPerAgentMinute`, and the ceiling and zone that night ran on. */
const RATE = costPerPoint(0.35)
const CEILING = percent(85)
const ZONE = zone('America/New_York')

/** The midnight lane's `until` is 08:00, so the reset is well inside the run. */
const CUTOFF = instant(1787832000000)

const TASKS: readonly Task[] = AUGUST_27_AT_0103.tasks.map((t) => ({
  id: taskId(t.id),
  budget: dollars(t.budget),
  minutes: duration(t.minutes),
  brief: t.brief,
  lock: null,
  ...('preconditions' in t
    ? {
        preconditions: [
          { kind: 'after' as const, tasks: t.preconditions[0].tasks.map(taskId) },
        ],
      }
    : {}),
}))

/** What the run had already finished, from its own sentinels. */
const WORLD = {
  finished: AUGUST_27_AT_0103.finished.map(taskId),
  paths: [],
  signals: [],
}

const READS = AUGUST_27_AT_0103.reads
const REFUSALS = AUGUST_27_AT_0103.refusals

const at = (i: number) => {
  const read = READS[i]
  if (read === undefined) throw new Error(`no reading ${i} in the fixture`)
  const now = instant(read.at)
  const window = headroom(read.readings as unknown as WindowReading[], RATE, now, ZONE, CEILING)
  const free = freeRoom(window, dollars(0)) // nothing was running; `committed` was 0
  if (free.kind !== 'known' || window.kind !== 'room')
    throw new Error('expected a known window')
  return {
    id: read.id,
    now,
    until: window.until,
    free,
    when: { now, deadline: CUTOFF } as When,
  }
}

const of = (id: string): Task => {
  const t = TASKS.find((t) => String(t.id) === id)
  if (t === undefined) throw new Error(`no ${id} in the fixture`)
  return t
}

describe('27 August, 01:03 — the thirty-seven idle minutes', () => {
  it('reads the window the run read: 66% with the reset 36 minutes out', () => {
    const { now, until, free } = at(2)
    expect(Math.round((until - now) / 60_000)).toBe(36)
    expect(free.dollars).toBeCloseTo(6.65)
  })

  it('reproduces the refusal the log recorded, under the old rule', () => {
    const { free } = at(2)
    const logged = REFUSALS.filter((r) => r.task === 'the-big-3d-read')
    const last = logged[logged.length - 1]
    if (last === undefined) throw new Error('the fixture lost its refusals')
    expect(logged.map((r) => r.why)).toContain('no-room')
    // The old rule, entire. $12 against $6.65.
    expect(of('the-big-3d-read').budget <= free.dollars).toBe(false)
    expect(of('the-big-3d-read').budget - free.dollars).toBeCloseTo(last.shortfall, 2)
  })

  it('starts the-big-3d-read at every one of those four readings', () => {
    for (let i = 0; i < READS.length; i += 1) {
      const { free, when } = at(i)
      expect(runnable(of('the-big-3d-read'), WORLD, [], free, when).kind).toBe('runnable')
    }
  })

  it('starts the other two the run refused for money as well', () => {
    const { free, when } = at(2)
    for (const id of ['imessage-inbound-poller', 'atlas-ui-prototype']) {
      expect(runnable(of(id), WORLD, [], free, when).kind).toBe('runnable')
    }
  })

  it('would still refuse them if the lane ended before the reset', () => {
    const { free, now, until } = at(2)
    const short: When = { now, deadline: until }
    for (const t of TASKS) {
      expect(runnable(t, WORLD, [], free, short).kind).toBe('blocked')
    }
  })

  it('prints the table', () => {
    const lines: string[] = []
    for (let i = 0; i < READS.length; i += 1) {
      const { id, now, until, free, when } = at(i)
      const face = (x: number) =>
        new Date(x).toLocaleTimeString('en-US', { hour12: false, timeZone: ZONE })
      const pct = READS[i]?.readings.find((r) => 'percent' in r)
      lines.push(
        `\n${face(now)}  event ${id}  window ${pct !== undefined && 'percent' in pct ? pct.percent : '?'}%  ` +
          `reset ${face(until)} (${Math.round((until - now) / 60_000)} min out)`,
        `  to the ceiling $${free.dollars.toFixed(2)} · to exhaustion $${free.toExhaustion.toFixed(2)} · a fresh window $${free.afterReset.toFixed(2)}`,
      )
      for (const t of TASKS) {
        const was = t.budget <= free.dollars ? 'runnable' : 'no-room'
        lines.push(
          `  ${String(t.id).padEnd(24)} $${t.budget} / ${t.minutes / 60_000}min` +
            `  sized against $${payingWindow(t, free, when).toFixed(2)}` +
            `  was ${was.padEnd(8)} now ${runnable(t, WORLD, [], free, when).kind}`,
        )
      }
    }
    console.log(lines.join('\n'))
    expect(lines.length).toBeGreaterThan(0)
  })
})
