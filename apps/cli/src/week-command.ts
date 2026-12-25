/**
 * `positronic week`: the seven-day window as the engine reads it.
 *
 * A caller planning against the weekly cap asks here rather than re-deriving
 * it. The state is seeded the way the daemon seeds a run, and every figure
 * comes from `@positronic/deciding`; this file parses flags, runs the meter
 * pools' readers and prints.
 */

import { execFile } from 'node:child_process'
import { parseArgs } from 'node:util'

import type { Instant } from '@positronic/deciding'
import { EMPTY_RUN_STATE, dayIndexOf, instant, nextWeekResetAt, percent, poolCreditOf, rollCrossedBy, weekCapFor, weekHeadroomPct, weekResetAt } from '@positronic/deciding'
import { seedFor } from '../../daemon/src/continuation.js'
import type { ArmedOverride } from '@positronic/records'
import { armedDir, readArmed } from '@positronic/runtime'
import type { Env, Result } from './control.js'
import { stateDir } from './control.js'
import type { InstallConfig } from './install-config.js'
import { readConfig } from './install-config.js'
import type { ObservedReport } from './observe-reissue.js'
import { observeWeek, observedReport, observedText, readTick } from './observe-reissue.js'

export const weekUsage = 'usage: positronic week --folder <instance folder> [--at <ISO time>] [--started <ISO time>] [--week <percent used>] [--readings <tick file>] [--lane <lane>] [--json]\n'

/** An override armed for a lane's run and not yet taken: what `--lane` adds. */
export type ArmedLine = {
  /** The night it is armed for, or `next` for the lane's next run. */
  readonly night: string
  /** The line it holds the week to, or `null` for the full lift. */
  readonly pct: number | null
  readonly armedAt: string
  readonly by: string
}

export type WeekReport = {
  readonly at: string
  readonly zone: string
  readonly resetAt: string
  readonly nextResetAt: string
  readonly dayIndex: number
  readonly role: string
  readonly capPct: number | null
  /** The week reading given with `--week`, and the cap less that reading: what the queue may still plan against. */
  readonly weekPct: number | null
  readonly headroomPct: number | null
  readonly startedAt: string | null
  readonly rolledAt: string | null
  /** With `--lane`: the lane's armed overrides, oldest first. */
  readonly armed?: readonly ArmedLine[]
  /** With `--readings`: the lines one observed tick appends, and the weekly figure after them. */
  readonly observed?: ObservedReport
  /** The dollars left in each metered pool that names a reader; `null` when it gave no figure. */
  readonly meters?: readonly MeterLine[]
}

export type MeterLine = { readonly pool: string; readonly leftUsd: number | null }

const byOf = (origin: ArmedOverride['origin']): string => {
  switch (origin.kind) {
    case 'human': return `human via ${origin.via}`
    case 'agent': return `agent ${origin.session}`
    case 'source': return `source ${origin.source}`
    case 'core': return `core ${origin.rule}`
    case 'schedule': return 'schedule'
  }
}

/** The lane's armings in the instance's state folder, as `positronic week --lane` lists them. */
export async function armedLines(config: InstallConfig, lane: string, env: Env = process.env): Promise<readonly ArmedLine[]> {
  const { armed } = await readArmed(armedDir(stateDir(config.name, env)), lane)
  return armed.map(({ record }) => ({ night: record.night ?? 'next', pct: record.pct ?? null, armedAt: record.armedAt, by: byOf(record.origin) }))
}

const armedText = (lines: readonly ArmedLine[]): string =>
  lines.length === 0 ? 'none' : lines.map((line) => `${line.night} ${line.pct === null ? 'full lift' : `to ${line.pct}%`} (${line.by}, ${line.armedAt})`).join('; ')

const METER_TIMEOUT_MS = 10_000

/**
 * One reader's print. A run that fails, overruns or prints anything but JSON
 * gives no figure. The deadline is this promise's own: a reader may ignore
 * SIGTERM, or leave a child of its own holding the pipe.
 */
function leftIn(command: readonly string[], folder: string, env: Env): Promise<number | null> {
  const [program, ...args] = command
  return new Promise((resolve) => {
    if (program === undefined) return resolve(null)
    let deadline: NodeJS.Timeout | undefined
    const done = (left: number | null): void => { clearTimeout(deadline); resolve(left) }
    // `execFile` throws rather than calls back for some paths, such as one through a file.
    try {
      const child = execFile(program, args, { cwd: folder, env, maxBuffer: 64 * 1024 }, (error, stdout) => {
        try {
          done(error === null ? poolCreditOf(JSON.parse(stdout) as unknown) : null)
        } catch { done(null) }
      })
      deadline = setTimeout(() => {
        child.kill('SIGKILL')
        child.stdout?.destroy()
        child.stderr?.destroy()
        done(null)
      }, METER_TIMEOUT_MS)
    } catch { done(null) }
  })
}

/** Read now, whatever `--at` says: a balance has no history to ask for. */
async function meterLines(config: InstallConfig, env: Env): Promise<readonly MeterLine[]> {
  const meters = Object.entries(config.pools ?? {}).flatMap(([pool, { budget }]) =>
    budget?.shape === 'metered' && budget.reader !== undefined ? [{ pool, command: budget.reader.command }] : [])
  return Promise.all(meters.map(async ({ pool, command }) => ({ pool, leftUsd: await leftIn(command, config.folder, env) })))
}

/** A balance under zero by less than half a cent rounds to zero, and zero has no sign. */
function dollarsText({ pool, leftUsd }: MeterLine): string {
  if (leftUsd === null) return `pool ${pool}: dollars left unknown`
  const figure = Math.abs(leftUsd).toFixed(2)
  return `pool ${pool}: ${leftUsd < 0 && Number(figure) !== 0 ? '-' : ''}$${figure} left`
}

const iso = (at: Instant): string => new Date(at).toISOString()

/** An ISO time with its zone stated; a bare wall time would be read in the machine's zone. */
function instantOf(flag: string, value: string): Instant {
  const parsed = Date.parse(value)
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) || !Number.isFinite(parsed)) throw new Error(`--${flag} needs an ISO time with Z or an offset, such as 2026-11-16T09:00:00Z`)
  return instant(parsed)
}

/** The week at `at` for a run seeded from this config, started at `started` and reading `week` percent used, when given. */
export function weekReport(config: InstallConfig, at: Instant, started: Instant | null = null, week: number | null = null): WeekReport {
  const state = { ...EMPTY_RUN_STATE(seedFor(config)), startedAt: started }
  const { weekPlan: plan, zone } = state
  const rolledAt = started === null ? null : rollCrossedBy(started, at, plan, zone)
  return {
    at: iso(at),
    zone,
    resetAt: iso(weekResetAt(at, plan, zone)),
    nextResetAt: iso(nextWeekResetAt(at, plan, zone)),
    dayIndex: dayIndexOf(at, plan, zone),
    role: state.weekRole,
    capPct: weekCapFor(state, at),
    weekPct: week,
    headroomPct: weekHeadroomPct(weekCapFor(state, at), week === null ? null : percent(week)),
    startedAt: started === null ? null : iso(started),
    rolledAt: rolledAt === null ? null : iso(rolledAt),
  }
}

export function formatWeek({ meters = [], ...report }: WeekReport): string {
  const lines = Object.entries(report).map(([key, value]) => `${key}: ${key === 'armed' ? armedText(report.armed ?? []) : key === 'observed' && report.observed !== undefined ? observedText(report.observed) : String(value ?? 'none')}`)
  return `${[...lines, ...meters.map(dollarsText)].join('\n')}\n`
}

/** One recorded tick observed by a run seeded from this config, at `at`. */
async function observed(config: InstallConfig, at: Instant, path: string): Promise<ObservedReport> {
  const { weekPlan: plan, zone } = EMPTY_RUN_STATE(seedFor(config))
  const tick = await readTick(path)
  return observedReport(observeWeek({ readings: tick.readings, previous: tick.previous, plan, zone, now: at }))
}

export async function week(args: readonly string[], now: () => number = Date.now, env: Env = process.env): Promise<Result> {
  let values: { folder?: string | undefined; at?: string | undefined; started?: string | undefined; week?: string | undefined; readings?: string | undefined; lane?: string | undefined; json?: boolean | undefined }
  try {
    const parsed = parseArgs({ args: [...args], options: { folder: { type: 'string' }, at: { type: 'string' }, started: { type: 'string' }, week: { type: 'string' }, readings: { type: 'string' }, lane: { type: 'string' }, json: { type: 'boolean' } } })
    values = parsed.values
  } catch { return { code: 1, stdout: '', stderr: weekUsage } }
  if (!values.folder) return { code: 1, stdout: '', stderr: weekUsage }
  try {
    const at = values.at === undefined ? instant(now()) : instantOf('at', values.at)
    const started = values.started === undefined ? null : instantOf('started', values.started)
    const used = values.week === undefined ? null : Number(values.week)
    if (used !== null && (!/^\d+(?:\.\d+)?$/.test(values.week ?? '') || used > 100)) throw new Error('--week needs the percent of the week used, from 0 to 100, such as 42')
    const config = await readConfig(values.folder)
    const base = weekReport(config, at, started, used)
    const withArmed = values.lane === undefined ? base : { ...base, armed: await armedLines(config, values.lane, env) }
    const withObserved = values.readings === undefined ? withArmed : { ...withArmed, observed: await observed(config, at, values.readings) }
    const meters = await meterLines(config, env)
    const report = meters.length === 0 ? withObserved : { ...withObserved, meters }
    return { code: 0, stdout: values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatWeek(report), stderr: '' }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` }
  }
}
