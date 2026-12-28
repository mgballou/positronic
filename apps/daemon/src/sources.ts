import { spawn } from 'node:child_process'
import type { PositronicConfig } from '../../../packages/records/src/schema.js'
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import { FILE_REMOVED, globMatches, newestSignal } from '../../../packages/deciding/src/commitment.js'
import type { RunState } from '../../../packages/deciding/src/event.js'
import { instant, sourceId } from '../../../packages/deciding/src/primitives.js'
import type { Instant, JsonValue, SourceId } from '../../../packages/deciding/src/primitives.js'
import { preconditionsOf } from '../../../packages/deciding/src/queue.js'
import type { ExternalEvent, Task } from '../../../packages/deciding/src/queue.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { reduce } from '../../../packages/deciding/src/index.js'
import { eventFold } from './event-fold.js'

function pathFrom(payload: JsonValue): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const path = (payload as { readonly [key: string]: JsonValue }).path
  return typeof path === 'string' ? path : null
}

/** The files under `folder`, and each folder below it that would not read. `folder` itself not reading throws. */
async function filesUnder(folder: string, recursive = true): Promise<{ files: string[]; unread: string[] }> {
  const files: string[] = []
  const unread: string[] = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return []
      if (directory === folder) throw error
      unread.push(`${directory}${sep}`)
      return []
    })
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (recursive && entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  await visit(folder)
  return { files, unread }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function queuedFileGlobs(state: RunState): string[] {
  const tasks: Task[] = [
    ...state.queue,
    ...state.running.map((entry) => entry.task),
  ]
  return [...new Set(tasks.flatMap((task) => preconditionsOf(task)
    .flatMap((precondition) => precondition.kind === 'file-exists' ? [precondition.glob] : [])))].sort()
}

type Source = NonNullable<PositronicConfig['sources']>[number]
type ProcessSource = Extract<Source, { kind: 'process' }>

function cronField(field: string, value: number, min: number, max: number): boolean {
  let matches = false
  for (const part of field.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part)
    if (!match || (match[1] === '*' && match[2])) throw new Error('invalid cron field')
    const start = match[1] === '*' ? min : Number(match[1])
    const end = Number(match[2] ?? (match[1] === '*' || match[3] ? max : start))
    const step = Number(match[3] ?? 1)
    if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1) throw new Error('invalid cron range')
    const includes = (n: number) => n >= start && n <= end && (n - start) % step === 0
    if (includes(value) || (max === 7 && value === 0 && includes(7))) matches = true
  }
  return matches
}

function clockMatches(cron: string, now: Instant): boolean {
  const date = new Date(now)
  const fields = cron.trim().split(/\s+/)
  const minute = cronField(fields[0]!, date.getMinutes(), 0, 59)
  const hour = cronField(fields[1]!, date.getHours(), 0, 23)
  const day = cronField(fields[2]!, date.getDate(), 1, 31)
  const month = cronField(fields[3]!, date.getMonth() + 1, 1, 12)
  const weekday = cronField(fields[4]!, date.getDay(), 0, 7)
  const either = !fields[2]!.startsWith('*') && !fields[4]!.startsWith('*')
  return minute && hour && month && (either ? day || weekday : day && weekday)
}

type Reading = { at: Instant; event?: ExternalEvent; failure?: string }
type Probe = { stop(): void; result?: Reading }

// Only the next input pass writes the result. Child callbacks never race log replay or close.
function launch(config: ProcessSource, folder: string, clock: () => number): Probe {
  const source = sourceId(config.id)
  const started = clock()
  const probe: Probe = { stop() {} }
  try {
    const child = spawn(config.command, config.args, { cwd: folder, stdio: 'ignore', timeout: 10_000, killSignal: 'SIGKILL' })
    probe.stop = () => { child.kill('SIGKILL') }
    child.once('error', () => { probe.result = { at: instant(clock()), failure: 'could not run command' } })
    child.once('close', (code, signal) => {
      const at = instant(clock())
      probe.result ??= {
        at,
        event: { source, at, kind: 'process-exited', payload: { code, signal, ranForMs: at - started } },
        ...(code === 0 ? {} : { failure: signal ? `terminated by ${signal}` : `exit code ${code}` }),
      }
    })
  } catch {
    probe.result = { at: instant(clock()), failure: 'could not run command' }
  }
  return probe
}

/** The files each source has said are there and has not said are gone, kept up as its signals arrive. */
const presentIn = eventFold<ExternalEvent, Map<SourceId, Set<string>>>(() => new Map(), (present, event) => {
  const path = pathFrom(event.payload)
  if (path === null) return
  if (event.kind === FILE_REMOVED) present.get(event.source)?.delete(path)
  else if (event.kind === 'file-appeared') {
    const paths = present.get(event.source) ?? new Set()
    present.set(event.source, paths.add(path))
  }
})

async function pathChanges(initial: RunState, now: Instant, source: SourceId, root: string, globs: string[], recursive: boolean) {
  const changes: ExternalEvent[] = []
  const present: ReadonlySet<string> = presentIn(initial.world.signals).get(source) ?? new Set()
  if (!globs.length && !present.size) return { changes, partial: false }
  const { files, unread } = await filesUnder(root, recursive)
  const onDisk = new Set(files)
  for (const path of files.sort()) {
    if (!present.has(path) && globs.some(glob => globMatches(glob, path))) {
      changes.push({ source, at: now, kind: 'file-appeared', payload: { path } })
    }
  }
  for (const path of [...present].sort()) {
    // A file nobody could look for is not a file that was removed.
    if (!onDisk.has(path) && !unread.some(folder => path.startsWith(folder))) {
      changes.push({ source, at: now, kind: FILE_REMOVED, payload: { path } })
    }
  }
  return { changes, partial: unread.length > 0 }
}

async function restoreFailures(log: EventLog, failures: Map<SourceId, Instant>) {
  for (const entry of await log.events()) {
    if (entry.kind === 'source.failed') failures.set(entry.source, entry.at)
    if (entry.kind === 'source.recovered') failures.delete(entry.source)
    // A clean exit is a recovery even where no line says so: the daemon died between the two, or the log is older.
    if (entry.kind === 'source.emitted' && entry.event.kind === 'process-exited') {
      const { payload } = entry.event
      if (typeof payload === 'object' && payload && 'code' in payload && payload.code === 0) failures.delete(entry.event.source)
    }
  }
}

export function sourceReaders(configs: readonly Source[], clock: () => number) {
  let markerId = 'path'
  while (configs.some(config => config.id === markerId)) markerId += '-markers'
  const completed = new Map<SourceId, Instant>()
  const probes = new Map<SourceId, Probe>()
  const failures = new Map<SourceId, Instant>()
  /** The last minute each clock has been judged up to. */
  const looked = new Map<SourceId, number>()
  let restored = false

  async function read(log: EventLog, initial: RunState, folder: string, now: Instant): Promise<RunState> {
    if (!restored) {
      await restoreFailures(log, failures)
      restored = true
    }

    let state = initial
    async function emit(event: ExternalEvent) {
      state = reduce(state, await log.append({ kind: 'source.emitted', at: now, event }))
    }
    async function failed(source: SourceId, detail: string) {
      if (failures.has(source)) return
      state = reduce(state, await log.append({ kind: 'source.failed', at: now, source, detail }))
      failures.set(source, now)
    }
    async function recovered(source: SourceId) {
      if (!failures.has(source)) return
      state = reduce(state, await log.append({ kind: 'source.recovered', at: now, source }))
      failures.delete(source)
    }

    async function paths(source: SourceId, root: string, globs: string[], recursive: boolean) {
      let found: Awaited<ReturnType<typeof pathChanges>>
      try { found = await pathChanges(initial, now, source, root, globs, recursive) }
      catch { return failed(source, 'could not read directory') }
      for (const event of found.changes) await emit(event)
      if (found.partial) await failed(source, 'could not read a folder under it')
      else await recovered(source)
    }

    const globs = queuedFileGlobs(initial)
    await paths(sourceId(markerId), folder, globs, true)
    for (const config of configs) {
      const source = sourceId(config.id)
      const last = newestSignal(initial.world.signals, source)
      if (config.kind === 'path') {
        const glob = resolve(folder, config.glob)
        const prefix = glob.split('*')[0]!
        const root = prefix.endsWith('/') ? resolve(prefix) : dirname(prefix)
        await paths(source, root, [glob], glob.slice(root.length + 1).includes('/') || glob.includes('**'))
      } else if (config.kind === 'clock') {
        let due: boolean
        try { due = clockMatches(config.cron, now) }
        catch { await failed(source, 'invalid cron expression'); continue }
        await recovered(source)
        // A minute no pass saw fires late, once: any since the last look or fire, or since the run began.
        const minute = Math.floor(now / 60_000)
        const since = looked.get(source) ?? (last ? Math.floor(last.at / 60_000) : Math.floor((initial.startedAt ?? now) / 60_000) - 1)
        for (let at = minute - 1; !due && at > since; at -= 1) due = clockMatches(config.cron, instant(at * 60_000))
        if (due && minute > since) await emit({ source, at: now, kind: 'clock-fired', payload: { cron: config.cron } })
        looked.set(source, Math.max(since, minute))
      } else {
        const probe = probes.get(source)
        if (!probe) {
          const at = completed.get(source) ?? Math.max(last?.at ?? -1, failures.get(source) ?? -1)
          if (at < 0 || (config.everyMs !== undefined && now - at >= config.everyMs)) {
            probes.set(source, launch(config, folder, clock))
          }
        } else if (probe.result) {
          const { event, failure } = probe.result
          if (event) await emit(event)
          if (failure) await failed(source, failure)
          else await recovered(source)
          completed.set(source, probe.result.at)
          probes.delete(source)
        }
      }
    }
    return state
  }

  return { read, close() { for (const probe of probes.values()) probe.stop() } }
}
