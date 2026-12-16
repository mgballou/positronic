import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { boot } from '../../apps/daemon/src/main.js'
import { machineLocks } from '../../packages/locks/src/index.js'
import type { HerdrRun } from '../../packages/runtime/src/herdr-session.js'
import { dollars, instant, mins, paneId, percent, taskId, zone } from '../../packages/deciding/src/primitives.js'
import type { Instant } from '../../packages/deciding/src/primitives.js'
import { classifyWeekFall, weekResetAt } from '../../packages/deciding/src/week.js'
import type { WeekPlan } from '../../packages/deciding/src/week.js'

const PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}
const NY = zone('America/New_York')
const at = (day: number, hour: number): Instant => instant(Date.UTC(2026, 8, day, hour + 4))
const figure = (value: number, time: Instant) => ({ percent: percent(value), readAt: time, resetAt: null })

describe('FM-US-08: the weekly window rolls at its configured reset', () => {
  it('distinguishes a real weekly reset from a misread fall within the same week', () => {
    const before = at(8, 3)
    const after = at(8, 6)

    expect(weekResetAt(before, PLAN, NY)).toBe(at(1, 5))
    expect(weekResetAt(after, PLAN, NY)).toBe(at(8, 5))
    expect(classifyWeekFall(figure(90, before), figure(2, after), PLAN, NY, 0)).toBe('reset')
  })
})

/** The first row's pane, and a second row's pane for the cases that need two. */
const PANE = 'w1:p1'
const OTHER = 'w2:p1'
/** Monday night, the last night of the week, and Tuesday morning just past the reset. */
const MONDAY = instant(Date.UTC(2026, 8, 7, 20, 0))
const RESET = instant(Date.UTC(2026, 8, 8, 9, 0))
const TUESDAY = instant(Date.UTC(2026, 8, 8, 9, 30))
const NEXT_RESET = RESET + 7 * 24 * 3_600_000
const FIVE_MONDAY = Date.UTC(2026, 8, 7, 23, 0)
/** A five-hour window opened before the weekly reset and still running after it. */
const FIVE_ACROSS = Date.UTC(2026, 8, 8, 11, 0)
const FIVE_TUESDAY = Date.UTC(2026, 8, 8, 14, 0)

/** What the pane's status line writes: a quiet five hours and the week as given. */
const payload = (week: number, weekReset: number, fiveReset: number) => JSON.stringify({
  rate_limits: {
    five_hour: { used_percentage: 10, resets_at: fiveReset / 1000 },
    seven_day: { used_percentage: week, resets_at: weekReset / 1000 },
  },
})

/** Herdr as the daemon's pane reader calls it, with every row's pane working. */
const herdrWith = (panes: readonly string[]): HerdrRun => (_program, args) => {
  const rest = args[0] === '--session' ? args.slice(2) : args
  if (rest[0] === 'pane' && rest[1] === 'list') return JSON.stringify({ result: { panes: panes.map((pane) => ({ pane_id: pane })) } })
  if (rest[0] === 'pane' && rest[1] === 'read') return JSON.stringify({ result: { text: 'Working on the brief\n❯ ' } })
  if (rest[0] === 'agent' && rest[1] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
  throw new Error(`unexpected call ${args.join(' ')}`)
}

/** A dispatching night run on Monday with one row running on each of `panes` and the row `next` queued. */
const mondayNight = async (scratch: string, panes: readonly string[]) => {
  const clock = { now: MONDAY as number }
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  await mkdir(join(home, '.claude', 'statusline'), { recursive: true })
  await mkdir(folder, { recursive: true })
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.seeds = { rate: 0.5, ceiling: 85 }
  /** Three seats in the Claude pool, so only the week can hold `next` beside two running rows. */
  config.lanes.push({ name: 'night', at: '20:00', until: '12:00', on: true, concurrency: 3, poolCaps: { claude: 3 } })
  await writeConfig(config)
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'night-run'],
    { HOME: home, XDG_STATE_HOME: scratch },
    {
      now: () => clock.now,
      herdrRun: herdrWith(panes),
      locks: machineLocks({ instance: config.name, root: join(scratch, 'positronic', 'machine', 'locks') }),
    },
  )
  if (!('log' in session)) throw new Error('the daemon did not boot')
  const origin = { kind: 'schedule' } as const
  const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
  const started = await session.log.append({ kind: 'run.started', at: MONDAY, origin, causedBy: claim?.id ?? null, deadline: null })
  await session.log.append({ kind: 'phase.entered', at: MONDAY, origin, causedBy: started.id, phase: 'dispatching', from: 'armed' })
  const running = panes.map((_pane, index) => `running-${String(index + 1)}`)
  await session.log.append({
    kind: 'queue.loaded', at: MONDAY, origin, causedBy: null,
    tasks: [...running, 'next'].map((id) => ({ id: taskId(id), budget: dollars(2), minutes: mins(30), lock: null, brief: 'queue/briefs/x.md' })),
  })
  for (const [index, pane] of panes.entries()) {
    await session.log.append({
      kind: 'task.started', at: MONDAY, task: taskId(running[index]!), pane: paneId(pane), model: null, effort: null, origin, causedBy: null,
    })
  }
  /** Write one pane's drop file, as its status line would. */
  const paint = (pane: string, text: string) => writeFile(join(home, '.claude', 'statusline', `${pane.replace(':', '-')}.json`), text)
  const weekly = async () => (await session.log.events()).filter((event) => event.kind.startsWith('week.'))
  return { session, clock, paint, weekly }
}

const starts = (decided: { readonly commands: readonly { readonly kind: string }[] }) =>
  decided.commands.filter((command) => command.kind === 'start-task')

/**
 * The daemon's side. A night run reads a spent week off a working pane's status
 * line and holds its next row; the clock then crosses Tuesday's 09:00 reset, the
 * pane writes the new week's figure, and the daemon must read it as a reset.
 */
describe('FM-US-08: the daemon reads the new week across the reset and starts rows again', () => {
  let scratch = ''
  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-fm-us-08-'))
  })
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true })
  })

  it('holds the next row on a spent week, then reads the reset and starts it', async () => {
    const { session, clock, paint, weekly } = await mondayNight(scratch, [PANE])
    try {
      await paint(PANE, payload(100, RESET, FIVE_MONDAY))
      await session.observeTasks()
      const monday = await session.nextDecision()
      expect(session.state.week).toMatchObject({ percent: 100, resetAt: RESET })
      expect(starts(monday)).toEqual([])

      clock.now = TUESDAY
      await paint(PANE, payload(1, NEXT_RESET, FIVE_TUESDAY))
      await session.observeTasks()
      const tuesday = await session.nextDecision()

      expect(await weekly()).toEqual([
        expect.objectContaining({ kind: 'week.read', percent: 100, at: MONDAY }),
        expect.objectContaining({ kind: 'week.read', percent: 1, at: TUESDAY, resetAt: NEXT_RESET }),
      ])
      expect(tuesday.commands).toContainEqual(expect.objectContaining({ kind: 'start-task', task: 'next' }))
    } finally {
      await session.close()
    }
  })

  it('does not let a weekly block past its reset win over the fresh figure', async () => {
    const { session, clock, paint, weekly } = await mondayNight(scratch, [PANE, OTHER])
    try {
      await paint(PANE, payload(99, RESET, FIVE_MONDAY))
      await paint(OTHER, payload(99, RESET, FIVE_MONDAY))
      await session.observeTasks()

      clock.now = TUESDAY
      await paint(PANE, payload(1, NEXT_RESET, FIVE_TUESDAY))
      await paint(OTHER, payload(100, RESET, FIVE_ACROSS))
      await session.observeTasks()
      const tuesday = await session.nextDecision()

      expect(await weekly()).toEqual([
        expect.objectContaining({ kind: 'week.read', percent: 99, at: MONDAY }),
        expect.objectContaining({ kind: 'week.read', percent: 1, at: TUESDAY, resetAt: NEXT_RESET }),
      ])
      expect(tuesday.commands).toContainEqual(expect.objectContaining({ kind: 'start-task', task: 'next' }))
    } finally {
      await session.close()
    }
  })

  it('writes a new reset at the same percentage, and admits against the new reading', async () => {
    const { session, clock, paint, weekly } = await mondayNight(scratch, [PANE])
    try {
      await paint(PANE, payload(100, RESET, FIVE_MONDAY))
      await session.observeTasks()

      clock.now = TUESDAY
      await paint(PANE, payload(100, NEXT_RESET, FIVE_TUESDAY))
      await session.observeTasks()
      const tuesday = await session.nextDecision()

      expect(await weekly()).toEqual([
        expect.objectContaining({ kind: 'week.read', percent: 100, at: MONDAY, resetAt: RESET }),
        expect.objectContaining({ kind: 'week.read', percent: 100, at: TUESDAY, resetAt: NEXT_RESET }),
      ])
      expect(session.state.week).toMatchObject({ readAt: TUESDAY, resetAt: NEXT_RESET })
      expect(starts(tuesday)).toEqual([])
    } finally {
      await session.close()
    }
  })
})
