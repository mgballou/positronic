/**
 * Vitest global setup: the run's temporary folders go to RAM, not the SSD.
 * A Mac has no /dev/shm and keeps the normal folder. POSITRONIC_TEST_TMP names another place.
 */
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** The most one full run holds in its temporary folders at once (54 MB measured, rounded up). */
const PEAK_BYTES = 100 * 1000 ** 2
/** RAM that must be available before the run takes some of it for files. */
export const NEEDED_BYTES = 4 * 1024 ** 3 + PEAK_BYTES

const PREFIX = 'positronic-tests-'

export type Machine = {
  /** The RAM-backed folder; absent on a Mac. */
  readonly shm: string
  readonly memAvailable: () => number | null
  readonly pid: number
}

export type Prepared = {
  /** One line to print when the run stays on the normal temporary folder. */
  readonly note: string | null
  readonly remove: () => void
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function discard(folder: string): void {
  // A process the run left behind may still be writing; retry, and leave the rest to the next sweep.
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  } catch {}
}

function sweep(base: string): void {
  let names: string[]
  try {
    names = readdirSync(base)
  } catch {
    return
  }
  for (const name of names) {
    const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length)) : NaN
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) discard(join(base, name))
  }
}

export function prepareTestTmp(env: NodeJS.ProcessEnv, machine: Machine): Prepared {
  const stay = (note: string | null): Prepared => ({ note, remove: () => {} })
  const override = env.POSITRONIC_TEST_TMP
  const base = override ? resolve(override) : machine.shm
  if (!override && !existsSync(base)) return stay(null)
  sweep(base)
  if (!override) {
    const available = machine.memAvailable()
    if (available === null || available <= NEEDED_BYTES) {
      const seen = available === null ? 'unreadable' : `${(available / 1e9).toFixed(1)} GB`
      return stay(`test temp: normal folder, not ${base} (MemAvailable ${seen}, needs over ${(NEEDED_BYTES / 1e9).toFixed(1)} GB)`)
    }
  }

  const folder = join(base, `${PREFIX}${machine.pid}`)
  try {
    if (override) mkdirSync(base, { recursive: true })
    else accessSync(base, constants.W_OK)
    discard(folder)
    mkdirSync(folder, { mode: 0o700 })
  } catch (error) {
    return stay(`test temp: normal folder, cannot write ${base} (${(error as NodeJS.ErrnoException).code})`)
  }

  const before = env.TMPDIR
  env.TMPDIR = folder
  return {
    note: null,
    remove: () => {
      discard(folder)
      if (before === undefined) delete env.TMPDIR
      else env.TMPDIR = before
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
  const { note, remove } = prepareTestTmp(process.env, { shm: '/dev/shm', memAvailable, pid: process.pid })
  if (note !== null) process.stderr.write(`${note}\n`)
  // Vitest turns SIGINT and SIGTERM into process.exit, so 'exit' covers them and a failed run.
  process.once('exit', remove)
  return () => {
    process.off('exit', remove)
    remove()
  }
}
