/**
 * Vitest global setup: the run's temporary folders go to RAM, not the SSD.
 * A Mac has no /dev/shm and keeps the normal folder. POSITRONIC_TEST_TMP names another place.
 */
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** Room for what one full run holds in its temporary folders at once, rounded well up. */
const PEAK_BYTES = 100 * 1000 ** 2
/** RAM that must be available before the run takes some of it for files. */
export const NEEDED_BYTES = 4 * 1024 ** 3 + PEAK_BYTES

const PREFIX = 'positronic-tests-'
/** The prefix, the coordinator's pid, and a suffix where an earlier folder of that pid was still in use. */
const RUN_FOLDER = new RegExp(`^${PREFIX}(\\d+)(?:-\\w+)?$`)

type Processes = {
  readonly alive: (pid: number) => boolean
  readonly list: (path: string) => string[]
  readonly text: (path: string) => string
  readonly link: (path: string) => string
}

export type Machine = {
  /** The RAM-backed folder; absent on a Mac. */
  readonly shm: string
  readonly memAvailable: () => number | null
  readonly pid: number
  readonly processes: Processes
}

export type Prepared = {
  /** One line to print when the run stays on the normal temporary folder. */
  readonly note: string | null
  /** Removes the run's folder unless a live process uses it; returns those processes. */
  readonly remove: () => number[]
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

const hostProcesses: Processes = {
  alive,
  list: path => readdirSync(path),
  text: path => readFileSync(path, 'utf8'),
  link: path => readlinkSync(path),
}

function read<T>(from: () => T, unreadable: T): T {
  // A process can end, or belong to someone else, between listing it and reading it.
  try {
    return from()
  } catch {
    return unreadable
  }
}

/** Whether `text` names `path` or something in it, and not a longer name that starts the same way. */
function mentions(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    if (!/[\w-]/.test(text.charAt(at + path.length))) return true
  }
  return false
}

/**
 * The other live processes that refer to `folder`: in their environment or arguments, as their
 * working directory, or through an open file. A test's child gets the folder in one of these.
 * Without /proc, as on a Mac, none can be seen.
 */
function users(folder: string, { pid: self, processes }: Machine): number[] {
  const paths = [...new Set([folder, read(() => realpathSync(folder), folder)])]
  const names = (text: string) => paths.some(path => mentions(text, path))
  return read(() => processes.list('/proc'), [])
    .map(Number)
    .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== self)
    .filter(pid => {
      const at = `/proc/${pid}`
      return ['environ', 'cmdline'].some(file => names(read(() => processes.text(`${at}/${file}`), '')))
        || names(read(() => processes.link(`${at}/cwd`), ''))
        || read(() => processes.list(`${at}/fd`), []).some(fd => names(read(() => processes.link(`${at}/fd/${fd}`), '')))
    })
}

function discard(folder: string, machine: Machine): number[] {
  const left = users(folder, machine)
  if (left.length > 0) return left
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  } catch {}
  return []
}

function sweep(base: string, machine: Machine): void {
  for (const name of read(() => readdirSync(base), [])) {
    const pid = Number(RUN_FOLDER.exec(name)?.[1])
    if (pid > 0 && !machine.processes.alive(pid)) discard(join(base, name), machine)
  }
}

/** Walk toward an existing parent once, then create each missing component once. */
function makeOverrideDirectory(base: string): void {
  const missing: string[] = []
  let current = base
  for (;;) {
    try {
      statSync(current)
      break
    } catch (error) {
      const parent = dirname(current)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error
      missing.push(current)
      current = parent
    }
  }
  // Recursive mkdir can retry indefinitely if a component returns ENOENT beneath an existing parent.
  for (const folder of missing.reverse()) {
    try {
      mkdirSync(folder)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !statSync(folder).isDirectory()) throw error
    }
  }
}

export function prepareTestTmp(env: NodeJS.ProcessEnv, machine: Machine): Prepared {
  const stay = (note: string | null): Prepared => ({ note, remove: () => [] })
  const override = env.POSITRONIC_TEST_TMP
  const base = override ? resolve(override) : machine.shm
  if (!override && !existsSync(base)) return stay(null)
  sweep(base, machine)
  if (!override) {
    const available = machine.memAvailable()
    if (available === null || available <= NEEDED_BYTES) {
      const seen = available === null ? 'unreadable' : `${(available / 1e9).toFixed(1)} GB`
      return stay(`test temp: normal folder, not ${base} (MemAvailable ${seen}, needs over ${(NEEDED_BYTES / 1e9).toFixed(1)} GB)`)
    }
  }

  let folder = join(base, `${PREFIX}${machine.pid}`)
  try {
    if (override) makeOverrideDirectory(base)
    else accessSync(base, constants.W_OK)
    // An earlier run with the same pid can have left a folder that a process still writes in.
    if (existsSync(folder) && discard(folder, machine).length > 0) folder = mkdtempSync(`${folder}-`)
    else mkdirSync(folder, { mode: 0o700 })
  } catch (error) {
    return stay(`test temp: normal folder, cannot write ${base} (${(error as NodeJS.ErrnoException).code})`)
  }

  const before = env.TMPDIR
  env.TMPDIR = folder
  return {
    note: null,
    remove: () => {
      if (before === undefined) delete env.TMPDIR
      else env.TMPDIR = before
      return discard(folder, machine)
    },
  }
}

function memAvailable(): number | null {
  try {
    const kib = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]
    return kib === undefined ? null : Number(kib) * 1024
  } catch {
    return null
  }
}

export default function setup(): () => void {
  const { note, remove } = prepareTestTmp(process.env, { shm: '/dev/shm', memAvailable, pid: process.pid, processes: hostProcesses })
  if (note !== null) process.stderr.write(`${note}\n`)
  const last = (): void => {
    const left = remove()
    if (left.length > 0) process.stderr.write(`test temp: kept for a later run to remove, still used by pid ${left.join(', ')}\n`)
  }
  // Vitest turns SIGINT and SIGTERM into process.exit, so 'exit' covers them and a failed run.
  process.once('exit', last)
  // Teardown runs before Vitest closes its workers; whatever still holds the folder is asked again at exit.
  return () => {
    if (remove().length === 0) process.off('exit', last)
  }
}
