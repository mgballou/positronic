/**
 * Whether a lock's holder is still the process that took it.
 *
 * A pid names a process only together with when it started: a holder that
 * dies leaves its file behind, pids wrap, and the next process to draw the
 * number answers signal 0 for a lock it never took. Copied from
 * assistant-core's `boot.ts`, which claims already use.
 */

import { execFileSync } from 'node:child_process'
// eslint-disable-next-line no-restricted-imports -- These reads are kernel process metadata.
import { readFileSync, readlinkSync } from 'node:fs'

/** Linux process identity, independent of the wall clock. */
type ProcessView = { readonly boot: string; readonly pidNamespace: string }
export type ProcessIdentity = ProcessView & { readonly ticks: string }

type ProcessHolder = { readonly pid: number; readonly started: number; readonly identity?: ProcessIdentity | undefined }

/** How the package asks about a process. Tests hand in their own. */
export type ProcessProbe = {
  readonly alive: (pid: number) => boolean
  /** When the process at `pid` started, epoch ms, or `null` when that cannot be read. */
  readonly startedAt: (pid: number) => number | null
  /** Omitted on platforms without a stable process identity. Null means a failed reading. */
  readonly identity?: (pid: number) => ProcessIdentity | null
  /** Whether this probe sees the recorded PID namespace. */
  readonly canCheckIdentity?: (identity: ProcessIdentity) => boolean
}

/**
 * How far apart two readings of one process's start may be and still be one
 * process when only POSIX elapsed time is available. `etime` has a second's
 * grain, and computing the start from wall time can move when the clock is set.
 */
export const SAME_START_WITHIN = 5 * 60 * 1000

const errno = (thrown: unknown): unknown =>
  typeof thrown === 'object' && thrown !== null && 'code' in thrown
    ? (thrown as { code?: unknown }).code
    : undefined

/** Signal 0. Only ESRCH proves the process is gone. */
export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (thrown: unknown) {
    return errno(thrown) !== 'ESRCH'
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

let processView: ProcessView | undefined
const linuxView = (): ProcessView | null => {
  if (processView !== undefined) return processView
  try {
    // A procfs mounted for a different PID namespace may use different numbers than signal 0.
    if (readlinkSync('/proc/self') !== String(process.pid)) return null
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    const pidNamespace = readlinkSync('/proc/self/ns/pid')
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(boot) || !/^pid:\[[0-9]+\]$/.test(pidNamespace)) return null
    return processView = { boot, pidNamespace }
  } catch {
    return null
  }
}

const linuxIdentity = (pid: number): ProcessIdentity | null => {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return null
  const view = linuxView()
  if (view === null) return null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The command name in parentheses can itself contain spaces and parentheses.
    const end = stat.lastIndexOf(')')
    if (end < 0) return null
    const ticks = stat.slice(end + 1).trim().split(/\s+/)[19] // field 22, counted from field 3
    return ticks !== undefined && /^[0-9]+$/.test(ticks) ? { ...view, ticks } : null
  } catch {
    return null
  }
}

export const systemProbe: ProcessProbe = {
  alive: pidAlive, startedAt: processStartedAt,
  ...(process.platform === 'linux' ? {
    identity: linuxIdentity,
    canCheckIdentity: (identity: ProcessIdentity) => {
      const view = linuxView()
      // On the same boot, a different PID namespace cannot establish that the holder died.
      return view !== null && (view.boot !== identity.boot || view.pidNamespace === identity.pidNamespace)
    },
  } : {}),
}

/** Without a successful identity reading the lock is written with its legacy fields. */
export const ownProcessHolder = (probe: ProcessProbe = systemProbe): ProcessHolder => {
  const pid = process.pid
  const started = ownStart()
  try {
    const identity = probe.identity?.(pid)
    if (identity != null) return { pid, started, identity }
  } catch { /* An unavailable probe cannot stamp an identity. */ }
  return { pid, started }
}

/** This process's start, from its own uptime rather than a `ps`. */
export const ownStart = (): number => Math.round(Date.now() - process.uptime() * 1000)

/** A changed wall clock cannot prove PID reuse where the system offers a stable identity. */
export const holderIsDead = (held: ProcessHolder, probe: ProcessProbe): boolean => {
  try {
    if (held.identity !== undefined && probe.canCheckIdentity?.(held.identity) === false) return false
    if (!probe.alive(held.pid)) return true
    if (held.identity !== undefined || probe.identity !== undefined) {
      // A legacy lock on Linux and a failed identity read are both inconclusive.
      if (held.identity === undefined || probe.identity === undefined) return false
      const current = probe.identity(held.pid)
      if (current === null || (current.boot === held.identity.boot && current.pidNamespace !== held.identity.pidNamespace)) return false
      return current.boot !== held.identity.boot || current.ticks !== held.identity.ticks
    }
    const started = probe.startedAt(held.pid)
    return started !== null && Math.abs(started - held.started) > SAME_START_WITHIN
  } catch {
    return false
  }
}
