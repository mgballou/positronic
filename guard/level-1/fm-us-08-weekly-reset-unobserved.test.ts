import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { herdrTaskRuntime } from '../../apps/cli/src/herdr-task.js'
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

const PANE = 'w1:p1'
/** Monday night, the last night of the week, and Tuesday morning just past the reset. */
const MONDAY = instant(Date.UTC(2026, 8, 7, 20, 0))
const RESET = instant(Date.UTC(2026, 8, 8, 9, 0))
const TUESDAY = instant(Date.UTC(2026, 8, 8, 9, 30))
const NEXT_RESET = RESET + 7 * 24 * 3_600_000

/** What the pane's status line writes: a quiet five hours and the week as given. */
const payload = (week: number, weekReset: number, fiveReset: number) => JSON.stringify({
  rate_limits: {
    five_hour: { used_percentage: 10, resets_at: fiveReset / 1000 },
    seven_day: { used_percentage: week, resets_at: weekReset / 1000 },
  },
})

/** Herdr as the daemon's pane reader calls it, with the one row's pane working. */
const herdrRun: HerdrRun = (_program, args) => {
  const rest = args[0] === '--session' ? args.slice(2) : args
  if (rest[0] === 'pane' && rest[1] === 'list') return JSON.stringify({ result: { panes: [{ pane_id: PANE }] } })
  if (rest[0] === 'pane' && rest[1] === 'read') return JSON.stringify({ result: { text: 'Working on the brief\n❯ ' } })
  if (rest[0] === 'agent' && rest[1] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
  throw new Error(`unexpected call ${args.join(' ')}`)
}

/**
 * The daemon's side. 30 August: the week reached 99% and no run read it. 3
 * October: rows stopped with 84% of the week left. Here a night run reads a
 * spent week off a working pane's status line and holds its next row; the
 * clock then crosses Tuesday's 09:00 reset, the pane writes the new week's
 * figure, and the daemon must read it as a reset and start the row.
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
    let now: number = MONDAY
    const home = join(scratch, 'home')
    const folder = join(scratch, 'instance')
    const drop = join(home, '.claude', 'statusline', 'w1-p1.json')
    await mkdir(join(home, '.claude', 'statusline'), { recursive: true })
    await mkdir(folder, { recursive: true })
    const answers = ['nova', folder, 'claude', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.seeds = { rate: 0.5, ceiling: 85 }
    config.lanes.push({ name: 'night', at: '20:00', until: '12:00', on: true, concurrency: 3 })
    await writeConfig(config)
    const herdr = herdrTaskRuntime(config, herdrRun, home)
    const session = await boot(
      ['--config', folder, '--lane', 'night', '--run', 'night-run'],
      { HOME: home, XDG_STATE_HOME: scratch },
      {
        now: () => now,
        observePane: herdr.observePane,
        locks: machineLocks({ instance: config.name, root: join(scratch, 'positronic', 'machine', 'locks') }),
      },
    )
    if (!('log' in session)) throw new Error('the daemon did not boot')
    try {
      const origin = { kind: 'schedule' } as const
      const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
      const started = await session.log.append({ kind: 'run.started', at: MONDAY, origin, causedBy: claim?.id ?? null, deadline: null })
      await session.log.append({ kind: 'phase.entered', at: MONDAY, origin, causedBy: started.id, phase: 'dispatching', from: 'armed' })
      await session.log.append({
        kind: 'queue.loaded', at: MONDAY, origin, causedBy: null,
        tasks: ['running', 'next'].map((id) => ({ id: taskId(id), budget: dollars(2), minutes: mins(30), lock: null, brief: 'queue/briefs/x.md' })),
      })
      await session.log.append({
        kind: 'task.started', at: MONDAY, task: taskId('running'), pane: paneId(PANE), model: null, effort: null, origin, causedBy: null,
      })

      await writeFile(drop, payload(100, RESET, Date.UTC(2026, 8, 7, 23, 0)))
      await session.observeTasks()
      const monday = await session.nextDecision()
      expect(session.state.week).toMatchObject({ percent: 100, resetAt: RESET })
      expect(monday.commands.filter((command) => command.kind === 'start-task')).toEqual([])

      now = TUESDAY
      await writeFile(drop, payload(1, NEXT_RESET, Date.UTC(2026, 8, 8, 14, 0)))
      await session.observeTasks()
      const tuesday = await session.nextDecision()

      const weekly = (await session.log.events()).filter((event) => event.kind.startsWith('week.'))
      expect(weekly).toEqual([
        expect.objectContaining({ kind: 'week.read', percent: 100, at: MONDAY }),
        expect.objectContaining({ kind: 'week.read', percent: 1, at: TUESDAY, resetAt: NEXT_RESET }),
      ])
      expect(tuesday.commands).toContainEqual(expect.objectContaining({ kind: 'start-task', task: 'next' }))
    } finally {
      await session.close()
    }
  })
})
