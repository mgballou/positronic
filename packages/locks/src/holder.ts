/**
 * Whether a lock's holder is still the process that took it.
 *
 * A pid names a process only together with when it started: a holder that
 * dies leaves its file behind, pids wrap, and the next process to draw the
 * number answers signal 0 for a lock it never took. Copied from
 * assistant-core's `boot.ts`, which claims already use.
 */

import { execFileSync } from 'node:child_process'

/** How the package asks about a process. Tests hand in their own. */
export type ProcessProbe = {
  readonly alive: (pid: number) => boolean
  /** When the process at `pid` started, epoch ms, or `null` when that cannot be read. */
  readonly startedAt: (pid: number) => number | null
}

/**
 * How far apart two readings of one process's start may be and still be one
 * process. `etime` has a second's grain, and on Linux it moves with a wall
 * clock that is set; a narrow window would hand a live lock to a second
 * engine, which is the worse mistake.
 */
export const SAME_START_WITHIN = 5 * 60 * 1000

const errno = (thrown: unknown): unknown =>
  typeof thrown === 'object' && thrown !== null && 'code' in thrown
    ? (thrown as { code?: unknown }).code
    : undefined

/** Signal 0. `EPERM` is a live process this user may not signal. */
export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (thrown: unknown) {
    return errno(thrown) === 'EPERM'
  }
}

/** `[[dd-]hh:]mm:ss`, as POSIX writes `etime`, in seconds. */
export const elapsedSeconds = (etime: string): number | null => {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime)
  if (m === null) return null
  const [, days, hours, minutes, seconds] = m
  return (
    Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds)
  )
}

/** Read from `ps -o etime=`, which POSIX names, so it holds on Linux and macOS. */
export const processStartedAt = (pid: number): number | null => {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (pid === process.pid) return ownStart()
  let out: string
  try {
    out = execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    })
  } catch {
    return null
  }
  const elapsed = elapsedSeconds(out.trim())
  return elapsed === null ? null : Date.now() - elapsed * 1000
}

export const systemProbe: ProcessProbe = { alive: pidAlive, startedAt: processStartedAt }

/** This process's start, from its own uptime rather than a `ps`. */
export const ownStart = (): number => Math.round(Date.now() - process.uptime() * 1000)

/**
 * Dead means no process at the pid, or one that started at another time. A
 * start that cannot be read says nothing, so it never clears a lock.
 */
export const holderIsDead = (
  held: { readonly pid: number; readonly started: number },
  probe: ProcessProbe,
): boolean => {
  if (!probe.alive(held.pid)) return true
  let now: number | null
  try {
    now = probe.startedAt(held.pid)
  } catch {
    // An unreadable start time cannot prove that a live pid was reused.
    return false
  }
  return now !== null && Math.abs(now - held.started) > SAME_START_WITHIN
}
