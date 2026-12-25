/**
 * `positronic <verb>`: the one writer of control files (ADR 0022).
 *
 * Skills and instance scripts never write a control file by hand; they call
 * this. The record is checked against `@positronic/records` and written by the
 * repository layer in `@positronic/runtime`, so a typo is refused before any
 * file exists.
 *
 * - **Every file has its own name**, and it is created, never replaced. Two
 *   writers at once land two files; neither can overwrite the other, so no
 *   lock is taken.
 * - **Errors are values.** A bad argument or a refused record is an exit code
 *   and one line on stderr, never a stack trace.
 */

import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

import type { ArmedOverride, ControlFile, ControlVerb } from '@positronic/records'
import { CONTROL_VERBS } from '@positronic/records'
import { RecordRefused, RecordUnreadable, archiveArmed, armedDir, readArmed, readText, repository, writeArmed } from '@positronic/runtime'
import type { Armed } from '@positronic/runtime'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { activeRuns } from './active-run.js'
import { refuseIfFenced } from './cutover-marker.js'
import { readConfig } from './install-config.js'
import { readInstanceList } from './instance-list.js'
import { laneNight } from './lane-window.js'

export type Env = Readonly<Record<string, string | undefined>>

export type Result = { readonly code: number; readonly stdout: string; readonly stderr: string }

/** The file was written. */
export const WRITTEN = 0
/** The record was refused, or the file could not be written. */
export const REFUSED = 1
/** The command line was wrong. */
export const USAGE = 2

export const usage = (): string =>
  [
    'usage: positronic <verb> --run <run id> [--instance <name>] [--session <id> | --via chat|cli]',
    '       positronic override-week --run <run id> [--pct <n>] [--instance <name>]',
    '       positronic override-week --lane <lane> [--for <YYYY-MM-DD>] [--pct <n>] [--instance <name>]',
    '       positronic restore-week-cap --lane <lane> [--for <YYYY-MM-DD>] [--instance <name>]',
    '       positronic answer --file <answer.json> [--instance <name>]',
    '',
    `verbs: ${CONTROL_VERBS.join(', ')}`,
    'The instance comes from --instance, or else POSITRONIC_INSTANCE.',
    '--pct holds the week to that line instead of lifting the cap in full.',
    "--lane arms the lane's next run, or with --for the run for that night;",
    'a run already holding the lane gets the control file instead.',
  ].join('\n')

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const isVerb = (word: string): word is ControlVerb => (CONTROL_VERBS as readonly string[]).includes(word)

/**
 * `$XDG_STATE_HOME/positronic/<instance>`. XDG says a relative
 * `XDG_STATE_HOME` is invalid and is ignored, so it falls back to
 * `~/.local/state` as an unset one does.
 */
export const stateDir = (instance: string, env: Env, home: string = homedir()): string => {
  return join(stateHome(env, home), 'positronic', instance)
}

/** The XDG state home, ignoring a relative XDG_STATE_HOME as invalid. */
export const stateHome = (env: Env, home: string = homedir()): string => {
  const state = env['XDG_STATE_HOME']
  return state !== undefined && isAbsolute(state) ? state : join(home, '.local', 'state')
}

/** The home a command runs under: the environment's own, as the control writer and its readers agree. */
const homeOf = (env: Env): string => env['HOME'] ?? homedir()

/** `$XDG_STATE_HOME/positronic/<instance>/control`. */
export const controlDir = (instance: string, env: Env, home: string = homedir()): string =>
  join(stateDir(instance, env, home), 'control')

/** A name no other writer, in this process or another, will pick. */
const fileName = (verb: ControlVerb | 'answer' | ControlFile['kind'], now: number): string =>
  `${String(now)}-${verb}-${String(process.pid)}-${randomBytes(4).toString('hex')}.json`

/** Who a control record says sent it: a person on the CLI by default. */
export type ControlOrigin = ControlCommand['origin']

type ControlCommand = Extract<ControlFile, { readonly kind: 'control' }>

/** The lane-arming verbs. */
type LaneVerb = Extract<ControlVerb, 'override-week' | 'restore-week-cap'>

export type ParsedControl =
  | { readonly kind: 'help' }
  | { readonly kind: 'bad'; readonly why: string }
  | {
      readonly kind: 'write'
      readonly verb: ControlVerb
      readonly run: string
      readonly instance: string
      readonly pct?: number
      readonly origin?: ControlOrigin
    }
  | {
      readonly kind: 'lane'
      readonly verb: LaneVerb
      readonly lane: string
      readonly night: string | null
      readonly instance: string
      readonly pct?: number
      readonly origin?: ControlOrigin
    }
  | { readonly kind: 'answer'; readonly file: string; readonly instance: string }

const LANE_NAME = /^[a-z][a-z0-9_-]*$/
const NIGHT = /^\d{4}-\d{2}-\d{2}$/
const PCT = /^\d+(?:\.\d+)?$/

/** `--pct`: a line above 0 and at most 100, or why not. */
const pctOf = (value: string): number | string => {
  const pct = Number(value)
  return PCT.test(value) && pct > 0 && pct <= 100 ? pct : '--pct needs a percent above 0 and at most 100, such as 85'
}

/** `--session` names an agent; `--via` a person on chat or the CLI. */
const originOf = (session: string | undefined, via: string | undefined): ControlOrigin | string | undefined => {
  if (session !== undefined && via !== undefined) return 'give --session or --via, not both'
  if (session !== undefined) return session.trim() === '' ? '--session needs an id' : { kind: 'agent', session }
  if (via === undefined) return undefined
  return via === 'chat' || via === 'cli' ? { kind: 'human', via } : '--via is chat or cli'
}

/** Read one command line without touching the disk; exported so shipped examples can be checked against it. */
export const parseControl = (argv: readonly string[], env: Env): ParsedControl => {
  let values: {
    run?: string | undefined; instance?: string | undefined; file?: string | undefined; help?: boolean | undefined
    lane?: string | undefined; for?: string | undefined; pct?: string | undefined; session?: string | undefined; via?: string | undefined
  }
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        run: { type: 'string' }, instance: { type: 'string' }, file: { type: 'string' },
        lane: { type: 'string' }, for: { type: 'string' }, pct: { type: 'string' },
        session: { type: 'string' }, via: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }))
  } catch (thrown: unknown) {
    return { kind: 'bad', why: thrown instanceof Error ? thrown.message : String(thrown) }
  }
  if (values.help === true) return { kind: 'help' }
  const [verb, ...extra] = positionals
  if (verb === undefined) return { kind: 'bad', why: 'name a verb' }
  if (verb === 'answer') {
    if (extra.length > 0) return { kind: 'bad', why: `unexpected argument ${extra[0] ?? ''}` }
    if (values.file === undefined) return { kind: 'bad', why: '--file is required for answer' }
    const instance = values.instance ?? env['POSITRONIC_INSTANCE']
    if (instance === undefined) return { kind: 'bad', why: 'name the instance with --instance or POSITRONIC_INSTANCE' }
    if (!PLAIN_NAME.test(instance)) return { kind: 'bad', why: `${instance} is not a plain instance name` }
    return { kind: 'answer', file: values.file, instance }
  }
  if (!isVerb(verb)) return { kind: 'bad', why: `${verb} is not a verb` }
  if (extra.length > 0) return { kind: 'bad', why: `unexpected argument ${extra[0] ?? ''}` }
  const laneVerb = verb === 'override-week' || verb === 'restore-week-cap'
  if (values.lane !== undefined && !laneVerb) return { kind: 'bad', why: `--lane is only for override-week and restore-week-cap` }
  if (values.lane !== undefined && values.run !== undefined) return { kind: 'bad', why: 'give --run or --lane, not both' }
  if (values.for !== undefined && values.lane === undefined) return { kind: 'bad', why: '--for needs --lane' }
  if (values.run === undefined && values.lane === undefined) return { kind: 'bad', why: laneVerb ? '--run or --lane is required' : '--run is required' }
  if (values.pct !== undefined && verb !== 'override-week') return { kind: 'bad', why: '--pct is only for override-week' }
  const pct = values.pct === undefined ? undefined : pctOf(values.pct)
  if (typeof pct === 'string') return { kind: 'bad', why: pct }
  const origin = originOf(values.session, values.via)
  if (typeof origin === 'string') return { kind: 'bad', why: origin }
  const instance = values.instance ?? env['POSITRONIC_INSTANCE']
  if (instance === undefined) return { kind: 'bad', why: 'name the instance with --instance or POSITRONIC_INSTANCE' }
  if (!PLAIN_NAME.test(instance)) return { kind: 'bad', why: `${instance} is not a plain instance name` }
  const extras = { ...(pct === undefined ? {} : { pct }), ...(origin === undefined ? {} : { origin }) }
  if (values.lane !== undefined) {
    if (!LANE_NAME.test(values.lane)) return { kind: 'bad', why: `${values.lane} is not a lane name` }
    if (values.for !== undefined && !NIGHT.test(values.for)) return { kind: 'bad', why: '--for needs the night as YYYY-MM-DD' }
    return { kind: 'lane', verb: verb as LaneVerb, lane: values.lane, night: values.for ?? null, instance, ...extras }
  }
  return { kind: 'write', verb, run: values.run ?? '', instance, ...extras }
}

const write = async (dir: string, path: string, record: ControlFile): Promise<Result> => {
  try {
    await mkdir(dir, { recursive: true })
    const created = await repository('controlFile').create(path, record)
    if (!created) return { code: REFUSED, stdout: '', stderr: `${path}: a file is already there\n` }
  } catch (thrown: unknown) {
    if (thrown instanceof RecordRefused) return { code: REFUSED, stdout: '', stderr: `${thrown.message}\n` }
    const why = thrown instanceof Error ? thrown.message : String(thrown)
    return { code: REFUSED, stdout: '', stderr: `${path}: not written: ${why}\n` }
  }
  return { code: WRITTEN, stdout: `${path}\n`, stderr: '' }
}

/**
 * The run of `instance` a live daemon holds on `lane`, or `null`. With
 * `night`, only that night's run counts. Injected in tests; the default asks
 * the machine locks, as `upgrade` does, and reads each live run's claim.
 */
export type LaneHolder = (instance: string, lane: string, night: string | null, env: Env) => Promise<string | null>

/** The lane a run's log says it claimed, or `null`. */
const claimedLane = (log: string): string | null => {
  for (const line of log.split('\n')) {
    if (!line.includes('"run.claimed"')) continue
    try {
      const event = JSON.parse(line) as { readonly kind?: unknown; readonly lane?: unknown }
      if (event.kind === 'run.claimed' && typeof event.lane === 'string') return event.lane
    } catch { /* a torn line says nothing */ }
  }
  return null
}

export const liveLaneHolder: LaneHolder = async (instance, lane, night, env) => {
  const home = homeOf(env)
  const dir = stateDir(instance, env, home)
  const live = await activeRuns(instance, dir, machineLocks({ instance, root: defaultLocksRoot(env, home) }))
  for (const { run } of live) {
    if (night !== null && run !== `${night}-${lane}`) continue
    const log = await readText(join(dir, 'runs', run, 'log.jsonl')).catch(() => null) ?? ''
    if (claimedLane(log) === lane) return run
  }
  return null
}

const localDate = (at: number): string => {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/**
 * The earliest night an arming for `lane` can still reach. The lane's window comes from the config of the
 * instance this machine lists under that name; with none to read, the night is today's date.
 */
const openNight = async (instance: string, lane: string, at: number, env: Env): Promise<string> => {
  try {
    const entry = (await readInstanceList(homeOf(env), env)).instances.find((listed) => listed.name === instance)
    if (entry !== undefined) {
      const { lanes } = await readConfig(entry.folder)
      const configured = lanes.find((candidate) => candidate.name === lane)
      if (configured !== undefined) return laneNight(configured, lanes, new Date(at))
    }
  } catch { /* an unreadable list or config says nothing about the window */ }
  return localDate(at)
}

const controlRecord = (verb: ControlVerb, runId: string, origin: ControlOrigin | undefined, pct: number | undefined): ControlFile => ({
  kind: 'control',
  verb,
  origin: origin ?? { kind: 'human', via: 'cli' },
  runId,
  ...(pct === undefined ? {} : { pct }),
})

/**
 * `override-week --lane` and `restore-week-cap --lane`.
 *
 * A live run on the lane gets the control file, so the caller need not know
 * whether the claim has happened. Otherwise `override-week` arms the lane's
 * next run, or the run for `--for`'s night, and then looks again: a run that
 * claimed in between either took the file at its claim or gets the control
 * file now. A night already gone is refused. `restore-week-cap` withdraws
 * the lane's armings (only `--for`'s, when given) and restores a live run.
 */
const laneCommand = async (
  parsed: Extract<ParsedControl, { readonly kind: 'lane' }>,
  env: Env,
  now: () => number,
  holder: LaneHolder,
): Promise<Result> => {
  const dir = controlDir(parsed.instance, env, homeOf(env))
  const armed = armedDir(stateDir(parsed.instance, env, homeOf(env)))
  const sendTo = async (run: string): Promise<Result> =>
    write(dir, join(dir, fileName(parsed.verb, now())), controlRecord(parsed.verb, run, parsed.origin, parsed.pct))
  const live = await holder(parsed.instance, parsed.lane, parsed.night, env)
  if (parsed.verb === 'restore-week-cap') {
    const { armed: armings } = await readArmed(armed, parsed.lane)
    const withdrawn: string[] = []
    for (const arming of armings) {
      if (parsed.night !== null && arming.record.night !== parsed.night) continue
      withdrawn.push(await archiveArmed(armed, 'withdrawn', arming))
    }
    const sent = live === null ? null : await sendTo(live)
    if (sent !== null && sent.code !== WRITTEN) return sent
    const lines = [...withdrawn.map((path) => `withdrawn ${path}`), ...(sent === null ? [] : [sent.stdout.trim()])]
    return { code: WRITTEN, stdout: lines.length === 0 ? `nothing armed or live on ${parsed.lane}\n` : `${lines.join('\n')}\n`, stderr: '' }
  }
  if (live !== null) return sendTo(live)
  if (parsed.night !== null && parsed.night < await openNight(parsed.instance, parsed.lane, now(), env)) {
    return { code: REFUSED, stdout: '', stderr: `${parsed.night} has gone; arm tonight or the lane's next run\n` }
  }
  const record: ArmedOverride = {
    kind: 'armed-override',
    lane: parsed.lane,
    night: parsed.night,
    armedAt: new Date(now()).toISOString(),
    origin: parsed.origin ?? { kind: 'human', via: 'cli' },
    ...(parsed.pct === undefined ? {} : { pct: parsed.pct }),
  }
  let path: string
  try {
    await mkdir(armed, { recursive: true })
    path = await writeArmed(armed, record)
  } catch (thrown: unknown) {
    if (thrown instanceof RecordRefused) return { code: REFUSED, stdout: '', stderr: `${thrown.message}\n` }
    return { code: REFUSED, stdout: '', stderr: `${armed}: not armed: ${thrown instanceof Error ? thrown.message : String(thrown)}\n` }
  }
  const claimed = await holder(parsed.instance, parsed.lane, parsed.night, env)
  if (claimed === null) return { code: WRITTEN, stdout: `${path}\n`, stderr: '' }
  // A run claimed after the first look. If its claim took the arming, the file is archived already. If
  // it claimed before the write, the arming is still here and the run after it would take it as well:
  // withdraw it, so the override reaches the live run alone.
  const withdrawn = await withdrawUntaken(armed, { path, record })
  if (typeof withdrawn !== 'string' && withdrawn !== null) return withdrawn
  const sent = await sendTo(claimed)
  if (sent.code !== WRITTEN) return sent
  return { ...sent, stdout: `${withdrawn === null ? path : `withdrawn ${withdrawn}`}\n${sent.stdout}` }
}

/** Archive an arming as withdrawn: its archive path, null when a claim took it first, or the refusal. */
const withdrawUntaken = async (dir: string, arming: Armed): Promise<string | null | Result> => {
  try {
    return await archiveArmed(dir, 'withdrawn', arming)
  } catch (thrown: unknown) {
    if ((thrown as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { code: REFUSED, stdout: '', stderr: `${arming.path}: armed, but a run claimed the lane and it could not be withdrawn: ${thrown instanceof Error ? thrown.message : String(thrown)}\n` }
  }
}

/** Write one record of another command, such as `queue`, under its own kind. `stdout` is its path. */
export const sendControl = (instance: string, env: Env, record: ControlFile, now: number): Promise<Result> => {
  const dir = controlDir(instance, env, homeOf(env))
  return write(dir, join(dir, fileName(record.kind, now)), record)
}

/** Run one command line. `argv` holds only the arguments, not node or the script. */
export const run = async (
  argv: readonly string[],
  env: Env,
  now: () => number = Date.now,
  holder: LaneHolder = liveLaneHolder,
): Promise<Result> => {
  const parsed = parseControl(argv, env)
  if (parsed.kind === 'help') return { code: WRITTEN, stdout: `${usage()}\n`, stderr: '' }
  if (parsed.kind === 'bad') return { code: USAGE, stdout: '', stderr: `positronic: ${parsed.why}\n${usage()}\n` }
  const fenced = await refuseIfFenced(parsed.instance, env, homeOf(env), 'control').then(() => null, (thrown: unknown) => thrown as Error)
  if (fenced !== null) return { code: REFUSED, stdout: '', stderr: `${fenced.message}\n` }
  if (parsed.kind === 'answer') {
    let record: ControlFile | null
    try {
      record = await repository('controlFile').read(parsed.file)
    } catch (thrown: unknown) {
      if (thrown instanceof RecordUnreadable) {
        return { code: REFUSED, stdout: '', stderr: `${thrown.message}\n` }
      }
      const why = thrown instanceof Error ? thrown.message : String(thrown)
      return { code: REFUSED, stdout: '', stderr: `${parsed.file}: not readable: ${why}\n` }
    }
    if (record === null) return { code: REFUSED, stdout: '', stderr: `${parsed.file}: not found\n` }
    const dir = controlDir(parsed.instance, env, homeOf(env))
    return write(dir, join(dir, fileName('answer', now())), record)
  }
  if (parsed.kind === 'lane') return laneCommand(parsed, env, now, holder)
  const dir = controlDir(parsed.instance, env, homeOf(env))
  return write(dir, join(dir, fileName(parsed.verb, now())), controlRecord(parsed.verb, parsed.run, parsed.origin, parsed.pct))
}

/**
 * the stop a lane's boot sends an earlier lane's run that
 * still holds the instance, with `schedule` as its origin. The daemon calls
 * this rather than write the file itself, so this module stays the one writer.
 * Returns the path written; throws when the record is refused or not written.
 */
export const writeScheduleStop = async (instance: string, run: string, env: Env, now: number): Promise<string> => {
  const dir = controlDir(instance, env, homeOf(env))
  const record: ControlFile = { kind: 'control', verb: 'stop', origin: { kind: 'schedule' }, runId: run }
  const result = await write(dir, join(dir, fileName('stop', now)), record)
  if (result.code !== WRITTEN) throw new Error(result.stderr.trim())
  return result.stdout.trim()
}
