import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, test } from 'vitest'
import type { Instant, WeekReading, WindowReading } from '@positronic/deciding'
import { DEFAULT_WEEK_PLAN, classifyWeekFall, clockFace, instant, mins, nextWeekResetAt, paneId, percent, zone } from '@positronic/deciding'
import { agreeingOn, observeWeek, parseTick } from '../src/observe-reissue.js'
import { questions, writeConfig } from '../src/install-config.js'
import { week, weekReport } from '../src/week-command.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

const PLAN = DEFAULT_WEEK_PLAN
const UTC = zone('UTC')
/** 4 September 2026, 20:44 UTC: the evening four working panes painted a lower figure. */
const NOW = instant(Date.UTC(2026, 8, 4, 20, 44))
/** The reset the cadence implies, which the payloads state unmoved. */
const RESET = nextWeekResetAt(NOW, PLAN, UTC)

const pane = (id: string, week: number, paneState: 'working' | 'idle', instrument: 'payload' | 'scrape', weekResetAt: Instant | null = RESET): WindowReading => ({
  kind: 'reading',
  percent: percent(20),
  resetFace: clockFace('11:00pm'),
  weekPercent: percent(week),
  weekResetAt,
  instrument,
  readAt: NOW,
  source: paneId(id),
  paneState,
})

const held = (pct: number, resetAt: Instant | null = RESET): WeekReading => ({ percent: percent(pct), from: paneId('p1'), readAt: instant(NOW - mins(10)), resetAt })

/** Three idle panes repainting the old figure, four working panes reading the reissued one. */
const SEPTEMBER_FOURTH: readonly WindowReading[] = [
  pane('idle-1', 46, 'idle', 'scrape'),
  pane('idle-2', 47, 'idle', 'scrape'),
  pane('idle-3', 48, 'idle', 'scrape'),
  pane('live-1', 1, 'working', 'payload'),
  pane('live-2', 6, 'working', 'payload'),
  pane('live-3', 6, 'working', 'payload'),
  pane('live-4', 6, 'working', 'payload'),
  { kind: 'absent', source: paneId('gone') },
]

const observe = (readings: readonly WindowReading[], previous: WeekReading | null, said?: ReadonlySet<Instant>) =>
  observeWeek({ readings, previous, plan: PLAN, zone: UTC, now: NOW, ...(said === undefined ? {} : { resetMovedSaid: said }) })

describe('observing counts the live panes that agree', () => {
  it('reads the 4 September shape as a reissue, with three agreeing, and moves the figure to 6', () => {
    const seen = observe(SEPTEMBER_FOURTH, held(48))
    expect(seen.lines).toEqual([{ at: NOW, kind: 'week.reissued', percent: 6, from: 'live-2', resetAt: RESET, agreeing: 3 }])
    expect(seen.week?.percent).toBe(6)
  })

  it('is the fault on main: with the count held at 0, the same tick is refused as a fall', () => {
    const next = { percent: percent(6), readAt: NOW, resetAt: RESET }
    expect(classifyWeekFall(held(48), next, PLAN, UTC, 0)).toBe('unpainted')
    expect(classifyWeekFall(held(48), next, PLAN, UTC, agreeingOn(SEPTEMBER_FOURTH, percent(6)))).toBe('reissued')
  })

  it('counts payload readings within two points, and never scrapes or idle repaints', () => {
    expect(agreeingOn(SEPTEMBER_FOURTH, percent(6))).toBe(3)
    expect(agreeingOn(SEPTEMBER_FOURTH, percent(4))).toBe(3)
    expect(agreeingOn(SEPTEMBER_FOURTH, percent(3))).toBe(1)
    expect(agreeingOn(SEPTEMBER_FOURTH, percent(47))).toBe(0)
  })

  it('refuses one live pane at 0 against a quiet machine at 44', () => {
    const seen = observe([pane('live', 0, 'working', 'payload'), pane('q1', 44, 'idle', 'scrape'), pane('q2', 44, 'idle', 'scrape')], held(44))
    expect(seen.lines).toHaveLength(1)
    expect(seen.lines[0]).toMatchObject({ kind: 'week.read_rejected', percent: 0, from: 'live' })
    expect(seen.week?.percent).toBe(44)
  })

  it('takes two live panes as the whole threshold', () => {
    const two = observe([pane('a', 3, 'working', 'payload'), pane('b', 4, 'working', 'payload')], held(44))
    expect(two.lines).toEqual([{ at: NOW, kind: 'week.reissued', percent: 4, from: 'b', resetAt: RESET, agreeing: 2 }])
  })

  it('still refuses four scraped panes that agree, because a scrape cannot say a pane is live', () => {
    const scraped = observe(['a', 'b', 'c', 'd'].map((id) => pane(id, 3, 'working', 'scrape', null)), held(44, null))
    expect(scraped.lines.map((line) => line.kind)).toEqual(['week.read_rejected'])
  })

  it('refuses a fall whose stated reset moved, however many panes agree', () => {
    const later = instant(RESET + mins(30))
    const moved = observe([pane('a', 3, 'working', 'payload', later), pane('b', 3, 'working', 'payload', later)], held(44))
    expect(moved.lines.map((line) => line.kind)).toEqual(['week.read_rejected'])
  })

  it('writes a moved reset once across a run, and again only when it moves again', () => {
    const moved = instant(RESET + mins(4 * 60))
    const first = observe([pane('a', 10, 'working', 'payload', moved)], held(9, moved))
    expect(first.lines).toEqual([
      { at: NOW, kind: 'week.reset_moved', configured: RESET, observed: moved },
      { at: NOW, kind: 'week.read', percent: 10, from: 'a', resetAt: moved },
    ])
    const second = observe([pane('a', 10, 'working', 'payload', moved)], first.week, first.resetMovedSaid)
    expect(second.lines).toEqual([])
    const again = instant(moved + mins(24 * 60))
    const third = observe([pane('a', 10, 'working', 'payload', again)], second.week, second.resetMovedSaid)
    expect(third.lines).toEqual([
      { at: NOW, kind: 'week.reset_moved', configured: RESET, observed: again },
      { at: NOW, kind: 'week.read', percent: 10, from: 'a', resetAt: again },
    ])
  })
})

describe('the default path is unchanged', () => {
  it('appends a plain week.read for a rise, nothing for a figure that held, and nothing with no weekly figure', () => {
    expect(observe([pane('a', 50, 'working', 'payload')], held(48)).lines).toEqual([{ at: NOW, kind: 'week.read', percent: 50, from: 'a', resetAt: RESET }])
    expect(observe([pane('a', 48, 'working', 'payload')], held(48)).lines).toEqual([])
    expect(observe([{ kind: 'absent', source: paneId('a') }], held(48))).toMatchObject({ lines: [], week: held(48) })
  })

  it('writes a new reset at the same percentage, and nothing when a scrape states no reset', () => {
    const later = instant(RESET + mins(7 * 24 * 60))
    expect(observe([pane('a', 48, 'working', 'payload', later)], held(48)).week).toMatchObject({ readAt: NOW, resetAt: later })
    expect(observe([pane('a', 48, 'working', 'scrape', null)], held(48)).lines).toEqual([])
  })

  it('counts no idle pane among those that agree', () => {
    expect(agreeingOn([pane('a', 6, 'working', 'payload'), pane('b', 6, 'idle', 'payload')], percent(6))).toBe(1)
  })

  it('reads the first figure as a plain week.read', () => {
    expect(observe([pane('a', 5, 'working', 'scrape', null)], null).lines).toEqual([{ at: NOW, kind: 'week.read', percent: 5, from: 'a', resetAt: null }])
  })
})

describe('a recorded tick', () => {
  it('reads epoch milliseconds and ISO times, and refuses a malformed tick', () => {
    const tick = parseTick(JSON.stringify({
      previous: { percent: 48, from: 'idle-3', readAt: '2026-09-04T20:34:00Z', resetAt: RESET },
      readings: [{ kind: 'reading', percent: 20, resetFace: '11:00pm', weekPercent: 6, weekResetAt: new Date(RESET).toISOString(), instrument: 'payload', readAt: NOW, source: 'live-2', paneState: 'working' }],
    }))
    expect(tick.previous).toEqual({ percent: 48, from: 'idle-3', readAt: instant(Date.parse('2026-09-04T20:34:00Z')), resetAt: RESET })
    expect(tick.readings[0]).toMatchObject({ weekPercent: 6, weekResetAt: RESET, readAt: NOW, instrument: 'payload' })
    expect(() => parseTick('[]')).toThrow('a readings array')
    expect(() => parseTick(JSON.stringify({ readings: [{ source: 'a', paneState: 'working', percent: 1, resetFace: '1:00pm', readAt: '2026-09-04T20:44' }] }))).toThrow('readings[0].readAt needs an instant')
  })
})

async function instance(root: string) {
  const folder = join(root, 'instance')
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', 'night@23:00-07:00']
  const config = await questions(async () => answers.shift()!, join(root, 'home'))
  await writeConfig(config)
  return config
}

const tickJson = JSON.stringify({ previous: held(48), readings: SEPTEMBER_FOURTH })

test('positronic week --readings reports the 4 September tick as a reissue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-observe-'))
  try {
    const config = await instance(root)
    const file = join(root, 'tick.json')
    await writeFile(file, tickJson)
    const at = new Date(NOW).toISOString()

    const result = await week(['--folder', config.folder, '--at', at, '--readings', file, '--json'])
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    const report = JSON.parse(result.stdout) as Record<string, unknown>
    expect(report['observed']).toEqual({
      lines: [{ at, kind: 'week.reissued', percent: 6, from: 'live-2', resetAt: new Date(RESET).toISOString(), agreeing: 3 }],
      weekPct: 6,
    })

    const env = { ...process.env, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'home/.config'), XDG_STATE_HOME: join(root, 'home/.local/state'), XDG_DATA_HOME: join(root, 'home/.local/share') }
    const printed = spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), 'week', '--folder', config.folder, '--at', at, '--readings', file], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 })
    expect(printed.status, printed.stderr).toBe(0)
    expect(printed.stdout).toContain(`observed: week.reissued percent=6 from=live-2 resetAt=${new Date(RESET).toISOString()} agreeing=3; week now 6`)

    // Without --readings the report is the plain week report, with no observed field.
    const plain = JSON.parse((await week(['--folder', config.folder, '--at', at, '--json'])).stdout) as Record<string, unknown>
    expect(plain).toEqual(JSON.parse(JSON.stringify(weekReport(config, NOW))))
    expect('observed' in plain).toBe(false)

    const bad = join(root, 'bad.json')
    await writeFile(bad, '{"readings": "none"}')
    expect(await week(['--folder', config.folder, '--readings', bad])).toEqual({ code: 1, stdout: '', stderr: '--readings needs a JSON object with a readings array\n' })
  } finally { await rm(root, { recursive: true, force: true }) }
}, 60_000)
