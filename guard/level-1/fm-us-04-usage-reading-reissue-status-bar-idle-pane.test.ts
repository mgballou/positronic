import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { boot } from '../../apps/daemon/src/main.js'
import { machineLocks } from '../../packages/locks/src/index.js'
import type { HerdrRun } from '../../packages/runtime/src/herdr-session.js'
import { clockFace, dollars, instant, mins, paneId, percent, taskId, zone } from '../../packages/deciding/src/primitives.js'
import type { Instant } from '../../packages/deciding/src/primitives.js'
import { classifyWeekFall } from '../../packages/deciding/src/week.js'
import type { WeekPlan } from '../../packages/deciding/src/week.js'
import type { WindowReading } from '../../packages/deciding/src/window.js'
import { isCurrent, weekReading } from '../../packages/deciding/src/window.js'

const NOW = instant(Date.UTC(2026, 8, 4, 20, 0))
const NY = zone('America/New_York')
const RESET = instant(Date.UTC(2026, 8, 8, 9, 0))
const PLAN: WeekPlan = {
  resets: { day: 'tuesday', at: '05:00' },
  humanReservePct: 3,
  noonDailyPct: 2.6,
  humanDay: { from: '08:00', to: '22:00' },
  finalNightTakesAll: true,
}

const reading = (
  source: string,
  weekly: number,
  instrument: 'payload' | 'scrape',
  paneState: 'working' | 'idle',
): WindowReading => ({
  kind: 'reading',
  percent: percent(41),
  resetFace: clockFace('2:00pm'),
  weekPercent: percent(weekly),
  weekResetAt: RESET,
  instrument,
  readAt: NOW,
  source: paneId(source),
  paneState,
})

const figure = (value: number, at: Instant) => ({ percent: percent(value), readAt: at, resetAt: RESET })

describe('FM-US-04: usage readings do not turn an idle pane into live spend', () => {
  it('takes the highest live payload and drops a much higher idle pane figure', () => {
    const readings = [
      reading('live-a:p1', 1, 'payload', 'working'),
      reading('live-b:p1', 6, 'payload', 'working'),
      reading('idle:p1', 48, 'scrape', 'idle'),
    ]

    expect(weekReading(readings)?.percent).toBe(6)
    expect(weekReading(readings)?.from).toBe('live-b:p1')
  })

  it('recognizes a weekly figure reissued in place after several live panes agree', () => {
    expect(classifyWeekFall(figure(44, instant(NOW - 60_000)), figure(3, NOW), PLAN, NY, 4)).toBe('reissued')
  })

  it('discards a five-hour face that resolves beyond the active window horizon', () => {
    const stale = reading('idle:p1', 48, 'scrape', 'idle')
    expect(isCurrent(stale, NOW, NY)).toBe(false)
  })
})

/** Three Claude panes: two working on low figures, one quiet on a much higher one. */
const PANES = [
  { task: 'live-a', pane: 'w1:p1', week: 11, working: true },
  { task: 'live-b', pane: 'w2:p1', week: 17, working: true },
  { task: 'quiet', pane: 'w3:p1', week: 73, working: false },
] as const
const pane = (task: string) => PANES.find((p) => p.task === task)?.pane ?? 'none'
/** The status line names a pane's file with a dash for the colon: `w1:p1` writes `w1-p1.json`. */
const dropFile = (task: string) => `${pane(task).replace(':', '-')}.json`

/** What a Claude Code status line writes down: both windows, resets as epoch seconds. */
const payload = (week: number) => JSON.stringify({
  session_id: 'session',
  rate_limits: {
    five_hour: { used_percentage: 30, resets_at: Date.UTC(2026, 8, 4, 23, 0) / 1000 },
    seven_day: { used_percentage: week, resets_at: RESET / 1000 },
  },
})

/** Herdr as the daemon's real pane reader calls it: a pane list, a screen and each agent's status. */
const fakeHerdr = (working: (task: string) => boolean): HerdrRun => (_program, args) => {
  const rest = args[0] === '--session' ? args.slice(2) : args
  if (rest[0] === 'pane' && rest[1] === 'list') {
    return JSON.stringify({ result: { panes: PANES.map((p) => ({ pane_id: pane(p.task) })) } })
  }
  if (rest[0] === 'pane' && rest[1] === 'read') return JSON.stringify({ result: { text: 'Working on the brief\n❯ ' } })
  if (rest[0] === 'agent' && rest[1] === 'get') {
    return JSON.stringify({ result: { agent: { agent_status: working(rest[2] ?? '') ? 'working' : 'idle' } } })
  }
  throw new Error(`unexpected call ${args.join(' ')}`)
}

/** A real daemon session with three Claude rows running and a drop file for each pane. */
const runningDaemon = async (scratch: string, working: (task: string) => boolean) => {
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const drop = join(home, '.claude', 'statusline')
  await mkdir(drop, { recursive: true })
  await mkdir(folder, { recursive: true })
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  for (const p of PANES) await writeFile(join(drop, dropFile(p.task)), payload(p.week))
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'night-run'],
    { HOME: home, XDG_STATE_HOME: scratch },
    {
      now: () => NOW,
      herdrRun: fakeHerdr(working),
      locks: machineLocks({ instance: config.name, root: join(scratch, 'positronic', 'machine', 'locks') }),
    },
  )
  if (!('log' in session)) throw new Error('the daemon did not boot')
  const origin = { kind: 'schedule' } as const
  await session.log.append({
    kind: 'queue.loaded', at: NOW, origin, causedBy: null,
    tasks: PANES.map((p) => ({ id: taskId(p.task), budget: dollars(2), minutes: mins(30), lock: null, brief: 'queue/briefs/x.md' })),
  })
  for (const p of PANES) {
    await session.log.append({
      kind: 'task.started', at: NOW, task: taskId(p.task), pane: paneId(pane(p.task)), model: null, effort: null, origin, causedBy: null,
    })
  }
  return session
}

/** Each named pane's status line writes its weekly figure; a pane left out has no drop file. Then one tick. */
const paint = async (
  session: { observeTasks(): Promise<unknown> },
  scratch: string,
  figures: Readonly<Partial<Record<(typeof PANES)[number]['task'], number>>>,
) => {
  for (const p of PANES) {
    const file = join(scratch, 'home', '.claude', 'statusline', dropFile(p.task))
    const figure = figures[p.task]
    if (figure === undefined) await rm(file, { force: true })
    else await writeFile(file, payload(figure))
  }
  await session.observeTasks()
}

const FIGURE_LINES: readonly string[] = ['week.read', 'week.reissued', 'week.read_rejected']

/**
 * The daemon's side of the rule. The core drops a reading marked idle; the
 * daemon is what marks it. A status-line drop file keeps a pane's last payload
 * after the pane goes quiet, five-hour block and all, so the payload cannot say
 * whether its pane is working. Herdr's agent status can, and the daemon's usage
 * meter marks each reading with it on the tick it reads the drop.
 */
describe('FM-US-04: the daemon marks an idle pane idle before its figure reaches the core', () => {
  let scratch = ''
  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-fm-us-04-'))
  })
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true })
  })

  const herdrSays = (task: string) => PANES.find((p) => p.task === task)?.working === true

  it('marks the quiet pane idle in the readings it writes, and reads the week off the working panes', async () => {
    const session = await runningDaemon(scratch, herdrSays)
    try {
      await session.observeTasks()
      const events = await session.log.events()
      const read = events.find((event) => event.kind === 'window.read')
      expect(read?.kind === 'window.read' && read.readings.map((r) => [r.source, r.kind === 'reading' && r.paneState])).toEqual([
        [pane('live-a'), 'working'],
        [pane('live-b'), 'working'],
        [pane('quiet'), 'idle'],
      ])
      expect(events.filter((event) => event.kind === 'week.read')).toEqual([
        expect.objectContaining({ percent: 17, from: pane('live-b'), resetAt: RESET }),
      ])
      expect(session.state.week?.percent).toBe(17)
    } finally {
      await session.close()
    }
  })

  it('(control) takes the high figure once herdr says that pane is working too', async () => {
    const session = await runningDaemon(scratch, () => true)
    try {
      await session.observeTasks()
      expect(session.state.week).toMatchObject({ percent: 73, from: pane('quiet') })
    } finally {
      await session.close()
    }
  })

  it('does not let an idle pane corroborate a weekly reissue', async () => {
    const session = await runningDaemon(scratch, herdrSays)
    try {
      await paint(session, scratch, { 'live-a': 60 })
      await paint(session, scratch, { 'live-a': 20, quiet: 20 })
      await session.observeTasks()
      const weekly = (await session.log.events()).filter((event) => FIGURE_LINES.includes(event.kind))
      expect(weekly).toEqual([
        expect.objectContaining({ kind: 'week.read', percent: 60 }),
        expect.objectContaining({ kind: 'week.read_rejected', percent: 20 }),
      ])
      expect(session.state.week?.percent).toBe(60)
    } finally {
      await session.close()
    }
  })

  it('(control) confirms the reissue when two working panes paint the lower figure', async () => {
    const session = await runningDaemon(scratch, herdrSays)
    try {
      await paint(session, scratch, { 'live-a': 60 })
      await paint(session, scratch, { 'live-a': 20, 'live-b': 20 })
      const weekly = (await session.log.events()).filter((event) => FIGURE_LINES.includes(event.kind))
      expect(weekly).toEqual([
        expect.objectContaining({ kind: 'week.read', percent: 60 }),
        expect.objectContaining({ kind: 'week.reissued', percent: 20, agreeing: 2 }),
      ])
      expect(session.state.week?.percent).toBe(20)
    } finally {
      await session.close()
    }
  })
})
