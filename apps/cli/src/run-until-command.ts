import { parseArgs } from 'node:util'

import { REFUSED, USAGE, WRITTEN } from './control.js'
import type { Result } from './control.js'
import { refuseIfFenced } from './cutover-marker.js'
import { WAIT_MS, homeFor, instanceFor, openRuns, tellRun } from './live-control.js'
import type { LiveDependencies } from './live-control.js'

const usage = 'usage: positronic run until <HH:MM> [--lane <lane>] [--folder <instance folder> | --instance <name>]\n'

/** The next local time `HH:MM` names after `now`, or null when it names none. */
export function nextTime(value: string, now: number): Date | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (match === null) return null
  const at = new Date(now)
  at.setHours(Number(match[1]), Number(match[2]), 0, 0)
  if (at.getTime() > now) return at
  at.setDate(at.getDate() + 1)
  // Set the hour again: a clock change overnight may have moved it.
  at.setHours(Number(match[1]), Number(match[2]), 0, 0)
  return at
}

const two = (value: number): string => String(value).padStart(2, '0')
const said = (at: Date): string => `${two(at.getHours())}:${two(at.getMinutes())} on ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`

/**
 * `positronic run until 05:30`: set the live run's cutoff. The run starts no
 * row whose planned minutes would end after it, and what runs may finish.
 */
export async function runUntilCommand(args: readonly string[], dependencies: LiveDependencies = {}): Promise<Result> {
  const env = dependencies.env ?? process.env, now = (dependencies.now ?? Date.now)()
  let parsed
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: { folder: { type: 'string' }, instance: { type: 'string' }, lane: { type: 'string' } } })
  } catch (error) { return { code: USAGE, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n${usage}` } }
  const { values, positionals } = parsed
  const until = positionals.length === 1 ? nextTime(positionals[0]!, now) : null
  if (until === null) return { code: USAGE, stdout: '', stderr: usage }
  try {
    const config = await instanceFor(values, env, dependencies.cwd ?? process.cwd())
    await refuseIfFenced(config.name, env, homeFor(env), 'run until')
    const live = (await openRuns(config, env, false)).filter((run) => run.live && (values.lane === undefined || run.lane === values.lane))
    if (live.length === 0) throw new Error(`no run of ${config.name}${values.lane === undefined ? '' : ` on ${values.lane}`} is live, so there is nothing to end`)
    if (live.length > 1) throw new Error(`more than one run is live; name one with --lane: ${live.map((run) => run.lane).join(', ')}`)
    const run = live[0]!
    if (config.lanes.find((lane) => lane.name === run.lane)?.weekly !== undefined) {
      throw new Error(`${run.lane} runs on a weekly schedule, which sets its own end; edit the schedule`)
    }
    const verdict = await tellRun(run, {
      kind: 'run-until', runId: run.run, origin: { kind: 'human', via: 'cli' }, until: until.toISOString(),
    }, env, now, dependencies.waitMs ?? WAIT_MS)
    if (verdict.kind === 'refused') throw new Error(`${run.run} refused it: ${verdict.detail}`)
    const effect = `${run.run} starts no row that would run past ${said(until)}; what runs may finish.`
    return { code: WRITTEN, stdout: verdict.kind === 'applied' ? `${effect}\n` : `Sent, but the run has not read it yet. Once it does: ${effect}\n`, stderr: '' }
  } catch (error) { return { code: REFUSED, stdout: '', stderr: `run until: ${error instanceof Error ? error.message : String(error)}\n` } }
}
