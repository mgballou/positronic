/**
 * Read one scheduler job (a launchd plist, or a systemd timer with its service) back into the
 * fields a cutover must compare: when it fires, in which time zone, for which lane and folder.
 * The same reader runs over the old assistant-core jobs and over Positronic's generated ones, so
 * a difference comes from the files themselves and never from the config that made them.
 */

export type Recurrence = { readonly kind: 'daily'; readonly at: string } | { readonly kind: 'other'; readonly raw: string }

export type JobSchedule = {
  /** The job's trigger file, such as `dev.assistant-core.codex.night.timer`. */
  readonly file: string
  /** The lane named by the job's `--lane` argument, when it has one. */
  readonly argumentLane: string | undefined
  readonly folder: string | undefined
  readonly recurrence: readonly Recurrence[]
  /** The zone the job names itself; `undefined` means the host's zone. */
  readonly zone: string | undefined
}

const unxml = (value: string): string => value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
const pad = (value: number): string => String(value).padStart(2, '0')
const daily = (hour: number, minute: number): Recurrence => ({ kind: 'daily', at: `${pad(hour)}:${pad(minute)}` })

export const describeRecurrence = (value: Recurrence): string => value.kind === 'daily' ? `daily at ${value.at}` : `${value.raw} (not a daily time)`

function laneArgument(args: readonly string[]): string | undefined {
  const at = args.indexOf('--lane')
  return at >= 0 ? args[at + 1] : undefined
}

function plistCalendar(text: string): Recurrence[] {
  const block = /<key>StartCalendarInterval<\/key>\s*(<dict>[\s\S]*?<\/dict>|<array>[\s\S]*?<\/array>)/.exec(text)?.[1]
  if (block === undefined) return [{ kind: 'other', raw: 'no StartCalendarInterval' }]
  const dicts = block.startsWith('<dict>') ? [block] : block.match(/<dict>[\s\S]*?<\/dict>/g) ?? []
  return dicts.map(dict => {
    const fields = new Map([...dict.matchAll(/<key>(\w+)<\/key>\s*<integer>(\d+)<\/integer>/g)].map(match => [match[1]!, Number(match[2])] as const))
    const hour = fields.get('Hour')
    const minute = fields.get('Minute')
    if (hour === undefined || minute === undefined || fields.size !== 2) return { kind: 'other', raw: `StartCalendarInterval ${[...fields].map(([key, value]) => `${key}=${value}`).join(' ') || '(empty)'}` }
    return daily(hour, minute)
  })
}

export function parsePlist(file: string, text: string): JobSchedule {
  const args = [...(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? '').matchAll(/<string>([\s\S]*?)<\/string>/g)].map(match => unxml(match[1]!))
  const folder = /<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1]
  const zone = /<key>TZ<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1]
  return { file, argumentLane: laneArgument(args), folder: folder === undefined ? undefined : unxml(folder), recurrence: plistCalendar(text), zone: zone === undefined ? undefined : unxml(zone) }
}

/** One `OnCalendar=` value. systemd reads a bare time, `daily`, or `*-*-* HH:MM[:SS]` as every day. */
function calendarExpression(raw: string): { recurrence: Recurrence; zone: string | undefined } {
  const tokens = raw.trim().split(/\s+/)
  const last = tokens.at(-1) ?? ''
  const zone = tokens.length > 1 && (/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(last) || last === 'UTC') ? last : undefined
  const body = (zone === undefined ? tokens : tokens.slice(0, -1)).join(' ')
  if (body === 'daily') return { recurrence: daily(0, 0), zone }
  const time = /^(?:\*-\*-\* )?(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(body)
  if (time !== null && Number(time[1]) <= 23 && Number(time[2]) <= 59 && Number(time[3] ?? 0) === 0) return { recurrence: daily(Number(time[1]), Number(time[2])), zone }
  return { recurrence: { kind: 'other', raw: `OnCalendar=${raw.trim()}` }, zone }
}

function systemdWords(line: string): string[] {
  return [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map(match => (match[1] ?? match[2] ?? '').replace(/\\(.)/g, '$1'))
}

export function parseTimer(file: string, timer: string, service: string): JobSchedule {
  const expressions = [...timer.matchAll(/^OnCalendar=(.*)$/gm)].map(match => calendarExpression(match[1]!))
  const exec = /^ExecStart=(.*)$/m.exec(service)?.[1]
  const folder = /^WorkingDirectory=(.*)$/m.exec(service)?.[1]
  const environment = /^Environment="?TZ=([^"\n]*)/m.exec(service)?.[1]
  return {
    file,
    argumentLane: exec === undefined ? undefined : laneArgument(systemdWords(exec)),
    folder: folder === undefined ? undefined : folder.replaceAll('%%', '%').replaceAll('\\\\', '\\'),
    recurrence: expressions.length ? expressions.map(item => item.recurrence) : [{ kind: 'other', raw: 'no OnCalendar' }],
    zone: expressions.find(item => item.zone !== undefined)?.zone ?? environment,
  }
}

export const parseJob = (file: string, text: string, paired: string): JobSchedule => file.endsWith('.plist') ? parsePlist(file, text) : parseTimer(file, text, paired)

/** The program a job runs: a plist's first `ProgramArguments` string, or a unit's first `ExecStart=` word. */
export function jobProgram(file: string, text: string): string | undefined {
  if (file.endsWith('.plist')) {
    const first = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1]
    return first === undefined ? undefined : unxml(first)
  }
  const exec = /^ExecStart=(.*)$/m.exec(text)?.[1]
  return exec === undefined ? undefined : systemdWords(exec)[0]?.replaceAll('%%', '%')
}

/** The CLI release a lane job starts: ProgramArguments[1] on launchd, word 2 of ExecStart on systemd. */
export function jobRuntime(file: string, text: string): string | undefined {
  if (file.endsWith('.plist')) {
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1]
    const values = args === undefined ? [] : [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(match => unxml(match[1]!))
    return values[1]
  }
  const exec = /^ExecStart=(.*)$/m.exec(text)?.[1]
  return exec === undefined ? undefined : systemdWords(exec)[1]?.replaceAll('%%', '%')
}

/** One `Environment=` line's assignments. systemd drops quotes anywhere in a word, so `KEY="v"` and `"KEY=v"` agree. */
function systemdAssignments(line: string): string[] {
  return [...line.matchAll(/(?:"(?:\\.|[^"\\])*"|[^\s"])+/g)].map(match => match[0].replace(/"((?:\\.|[^"\\])*)"/g, (_quoted, inner: string) => inner.replace(/\\(.)/g, '$1')).replaceAll('%%', '%'))
}

/** One variable a job sets: from a plist's `EnvironmentVariables`, or the last `Environment=` assignment in a unit. */
export function jobVariable(file: string, text: string, key: string): string | undefined {
  if (file.endsWith('.plist')) {
    const variables = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? ''
    const value = [...variables.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].find(match => unxml(match[1]!) === key)?.[2]
    return value === undefined ? undefined : unxml(value)
  }
  const values = [...text.matchAll(/^Environment=(.*)$/gm)].flatMap(match => systemdAssignments(match[1]!)).filter(item => item.startsWith(`${key}=`))
  return values.at(-1)?.slice(key.length + 1)
}

/** The zone a job without its own `TZ` runs in: the `TZ` variable, else the system zone. */
export const hostZone = (env: NodeJS.ProcessEnv = process.env): string => {
  const configured = env['TZ']
  return configured !== undefined && configured !== '' ? configured.replace(/^:/, '') : Intl.DateTimeFormat().resolvedOptions().timeZone
}

type Wall = { year: number; month: number; day: number; hour: number; minute: number; second: number }

function wallClock(zone: string, ms: number): Wall {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms))
  const get = (type: string): number => Number(parts.find(part => part.type === type)?.value)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') }
}

const offsetAt = (zone: string, ms: number): number => {
  const wall = wallClock(zone, ms)
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(ms / 1000) * 1000
}

/** The first instant after `now` when the wall clock in `zone` reads `at`. Throws on an unknown zone. */
export function nextDaily(at: string, zone: string, now: Date): Date {
  const [hour, minute] = at.split(':').map(Number) as [number, number]
  const today = wallClock(zone, now.getTime())
  for (let ahead = 0; ahead < 3; ahead += 1) {
    const wall = Date.UTC(today.year, today.month - 1, today.day + ahead, hour, minute)
    const instant = wall - offsetAt(zone, wall - offsetAt(zone, wall))
    if (instant > now.getTime()) return new Date(instant)
  }
  throw new Error(`No next time for ${at} in ${zone}`)
}
