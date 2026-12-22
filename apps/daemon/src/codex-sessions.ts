/**
 * **Codex's usage windows, read off the session files it already writes.**
 *
 * Every `token_count` event Codex writes into `$CODEX_HOME/sessions/**` carries
 * `payload.rate_limits`: the account's reported windows, each with a
 * `used_percent` and a `resets_at` in epoch seconds. The agent repo's
 * `codex_usage.py --json` prints the newest one, and until this the daemon ran
 * that script under a ten-second timeout on every tick.
 *
 * **The script reads every line of every file, and a timeout kept the last
 * figure.** On 2 October the tree was 635 files and 3.2 GB, and the script
 * took 2.4 s on an idle machine. During a burn the sessions being written are
 * the big ones and the machine is loaded, and a read that ran past ten seconds
 * appended no `pool.budget_read` — so the pool kept whatever it read last. On
 * `2026-10-02-midnight` 53 of 986 ticks carried no Codex reading, and they were
 * the burns: 13 of the 16 ticks from 03:03 to 03:15, while the sessions read
 * 55% → 86% → 97% and the five-hour limit hit at 03:15, and 15 of the ticks from
 * 05:30 to 06:05, while they read 46% → 100%. The `codex` pool went five
 * minutes unread, 03:05:08 to 03:10:08, across the steepest of it.
 *
 * So this reads as little as the answer needs:
 *
 * - **Newest file first, and stop at a file last written well before the
 *   newest reading.** A file cannot hold an event newer than its own mtime, so
 *   once a reading at `R` is in hand, a file last written before `R` has
 *   nothing newer to give. `HIT_SLACK` reads a little further back than that,
 *   because a limit hit lands seconds after the last reading in its own file
 *   and another session can write one in between.
 * - **The tail of each file, grown only when it holds no reading.** The newest
 *   `token_count` is near the end of a live session, and a 28.8 MB rollout
 *   (one of 2 October's) costs a 256 KiB read rather than the whole file.
 * - **A file unchanged since the last read is not read again.** Its answer is
 *   kept by path, mtime and size.
 *
 * **A `usage_limit_exceeded` turn is a reading too.** On 2 October the turn
 * that ended `spc-open-prs-current` at 07:15:09Z carried
 * `task_complete.error.codex_error_info = "usage_limit_exceeded"`, and the last
 * windowed reading before it, 0.3 s earlier, said 99%. The limit is a fact the
 * reading does not state, and a figure under the ceiling lets a row start into
 * a window that is shut. So the window the hit was against — the fullest in
 * that file's newest reading — reads as **100** until its `resets_at`,
 * and the hit is remembered for that long: a newer session can bury the file
 * that held it, and the account is no less shut for that.
 *
 * The print is `CodexUsagePrint`, the shape `codex_usage.py --json` prints, so
 * `codexWindowPercent` and `codexWeekOf` read it unchanged. `~/.codex/auth.json`
 * is never read and no endpoint is called, as with the script.
 */

import type { Dirent } from 'node:fs'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { instant } from '../../../packages/deciding/src/index.js'
import type { CodexUsagePrint, Instant } from '../../../packages/deciding/src/index.js'

/** How far before the newest reading a file is still read for a limit hit. */
const HIT_SLACK_MS = 5 * 60_000

/** The first read of a file's tail; doubled until it holds a reading or the whole file. */
const FIRST_CHUNK = 256 * 1024

type Limits = {
  readonly primary?: Window | null
  readonly secondary?: Window | null
  readonly plan_type?: string | null
  readonly rate_limit_reached_type?: string | null
}

type Window = {
  readonly used_percent?: number
  readonly window_minutes?: number
  readonly resets_at?: number
}

type Reading = { readonly at: number; readonly limits: Limits }

/**
 * What one file gives: its newest windowed reading, its newest limit hit, and
 * the newest reading at or before that hit — the one that says which window
 * the hit shut.
 */
type FileAnswer = {
  readonly reading: Reading | null
  readonly hitAt: number | null
  readonly beforeHit: Reading | null
}

type Cached = { readonly mtimeMs: number; readonly size: number; readonly answer: FileAnswer }

/** A standing limit: the window it shut, and when that window opens again. */
type Hit = { readonly windowMinutes: number; readonly resetsAt: number }

export type CodexSessionsReader = (now: Instant) => Promise<CodexUsagePrint & { readonly readAt: Instant | null }>

/**
 * A reader over one sessions directory. Stateful by design: it keeps each
 * file's last answer and every limit hit until its window resets, so build one
 * per process and call it every tick.
 */
export function codexSessionsReader(sessionsDir: string): CodexSessionsReader {
  const cache = new Map<string, Cached>()
  /** Each standing hit by the file that recorded it, so that file can take it back. */
  const hits = new Map<string, Hit>()

  return async (now) => {
    const nowMs = Number(now)
    const files = await rolloutsNewestFirst(sessionsDir)

    /**
     * A file gone from the tree has no answer worth keeping, and a process
     * that runs for weeks would otherwise keep one per session ever read. Its
     * hit is kept: the account is no less shut for the file being gone.
     */
    const listed = new Set(files.map((f) => f.path))
    for (const path of cache.keys()) if (!listed.has(path)) cache.delete(path)

    let best: Reading | null = null
    const seen: Reading[] = []
    const orphanHits: { readonly path: string; readonly at: number }[] = []
    for (const f of files) {
      if (best !== null && f.mtimeMs < best.at - HIT_SLACK_MS) break

      const known = cache.get(f.path)
      const answer =
        known !== undefined && known.mtimeMs === f.mtimeMs && known.size === f.size
          ? known.answer
          : await readTail(f.path, f.size)
      if (answer === null) continue
      cache.set(f.path, { mtimeMs: f.mtimeMs, size: f.size, answer })

      if (answer.reading !== null) seen.push(answer.reading)
      if (answer.reading !== null && (best === null || answer.reading.at > best.at)) {
        best = answer.reading
      }
      /**
       * **A hit stands only while nothing in its own session was read after
       * it.** A session that goes on past a reset writes readings after its
       * hit; read as the fuller window of the newest one, a post-reset 0% on
       * the five-hour window pinned the week at 100 for days. Six of the 21
       * hit files on this machine go on that way.
       *
       * The same goes for a hit already remembered: a session read once at
       * its hit and read again past it takes the hit back.
       */
      if (
        answer.hitAt === null ||
        (answer.reading !== null && answer.reading.at > answer.hitAt)
      ) {
        hits.delete(f.path)
        continue
      }
      if (answer.beforeHit === null) {
        orphanHits.push({ path: f.path, at: answer.hitAt })
        continue
      }
      remember(hits, f.path, hitOf(answer.beforeHit, answer.hitAt))
    }

    /**
     * A session that hit the limit before it wrote a windowed reading of its
     * own — one started into an account already shut — is read against the
     * newest reading any session took at or before its hit.
     */
    for (const { path, at } of orphanHits) {
      const before = seen
        .filter((r) => r.at <= at)
        .reduce<Reading | null>((a, r) => (a === null || r.at > a.at ? r : a), null)
      remember(hits, path, hitOf(before, at))
    }

    const nowSec = nowMs / 1000
    for (const [path, hit] of hits) if (hit.resetsAt <= nowSec) hits.delete(path)

    return printOf(best, shutUntil(hits.values()), nowSec)
  }
}

function remember(hits: Map<string, Hit>, path: string, hit: Hit | null): void {
  if (hit !== null) hits.set(path, hit)
}

/** The latest reset each window is shut until, across every standing hit. */
function shutUntil(hits: Iterable<Hit>): Map<number, number> {
  const shut = new Map<number, number>()
  for (const h of hits)
    shut.set(h.windowMinutes, Math.max(shut.get(h.windowMinutes) ?? 0, h.resetsAt))
  return shut
}

/**
 * The window a hit shut: the fuller one in the reading taken just before it.
 *
 * Its `resets_at` is capped at one window length past the hit. A window
 * resets within its own length, and a value past that — epoch milliseconds
 * where seconds belong, say — would otherwise read the window as shut for
 * as long as the process runs.
 */
function hitOf(reading: Reading | null, hitAtMs: number): Hit | null {
  if (reading === null) return null
  const windows = [reading.limits.primary, reading.limits.secondary].filter(
    (w): w is Window =>
      w != null &&
      typeof w.used_percent === 'number' &&
      typeof w.window_minutes === 'number' &&
      typeof w.resets_at === 'number',
  )
  const fullest = windows.reduce<Window | null>(
    (a, w) => (a === null || (w.used_percent ?? 0) > (a.used_percent ?? 0) ? w : a),
    null,
  )
  if (fullest === null) return null
  const minutes = fullest.window_minutes ?? 0
  return {
    windowMinutes: minutes,
    resetsAt: Math.min(fullest.resets_at ?? 0, hitAtMs / 1000 + minutes * 60),
  }
}

function printOf(
  best: Reading | null,
  hits: ReadonlyMap<number, number>,
  nowSec: number,
): CodexUsagePrint & { readonly readAt: Instant | null } {
  if (best === null) return { reading: null, readAt: null }

  const windows = [best.limits.primary, best.limits.secondary]
    .filter((w): w is Window => w != null)
    .map((w) => {
      const minutes = w.window_minutes
      const shut = typeof minutes === 'number' ? hits.get(minutes) : undefined
      if (typeof minutes === 'number' && shut !== undefined && shut > nowSec) {
        return {
          used_percent: Math.max(w.used_percent ?? 0, 100),
          window_minutes: minutes,
          resets_at: shut,
          reset: false,
        }
      }
      return {
        ...(typeof w.used_percent === 'number' ? { used_percent: w.used_percent } : {}),
        ...(typeof w.window_minutes === 'number' ? { window_minutes: w.window_minutes } : {}),
        ...(typeof w.resets_at === 'number' ? { resets_at: w.resets_at } : {}),
        reset: typeof w.resets_at === 'number' && w.resets_at <= nowSec,
      }
    })
  const planType = best.limits.plan_type
  return { windows, readAt: instant(best.at), ...(typeof planType === 'string' && planType !== '' ? { planType } : {}) }
}

type Rollout = { readonly path: string; readonly mtimeMs: number; readonly size: number }

async function rolloutsNewestFirst(root: string): Promise<readonly Rollout[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true })
  } catch {
    return []
  }
  const paths = entries
    .filter((e) => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl'))
    .map((e) => join(e.parentPath, e.name))
  const stated = await Promise.all(
    paths.map(async (path): Promise<Rollout | null> => {
      try {
        const s = await stat(path)
        return { path, mtimeMs: s.mtimeMs, size: s.size }
      } catch {
        return null
      }
    }),
  )
  return stated.filter((r): r is Rollout => r !== null).sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/**
 * The newest windowed reading and the newest limit hit in a file's tail,
 * reading further back only while the tail holds no reading. `null` when the
 * file could not be read.
 */
async function readTail(path: string, size: number): Promise<FileAnswer | null> {
  let chunk = FIRST_CHUNK
  for (;;) {
    const start = Math.max(0, size - chunk)
    try {
      const parts: Buffer[] = []
      for await (const part of createReadStream(path, { start })) parts.push(Buffer.from(part))
      const lines = Buffer.concat(parts).toString('utf8').split('\n')
      /** A tail that starts mid-line starts with a fragment, and a fragment is not an event. */
      if (start > 0) lines.shift()
      const answer = scan(lines)
      if (answer.reading !== null || start === 0) return answer
      chunk *= 2
    } catch {
      return null
    }
  }
}

function scan(lines: readonly string[]): FileAnswer {
  const readings: Reading[] = []
  let hitAt: number | null = null
  for (const line of lines) {
    const isCount = line.includes('"token_count"') && line.includes('"rate_limits"')
    const isHit = line.includes('usage_limit_exceeded')
    if (!isCount && !isHit) continue

    let event: { timestamp?: unknown; payload?: Record<string, unknown> }
    try {
      event = JSON.parse(line) as typeof event
    } catch {
      continue
    }
    const at = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN
    if (!Number.isFinite(at)) continue
    const payload = event.payload ?? {}

    if (payload['type'] === 'token_count') {
      const limits = payload['rate_limits'] as Limits | null | undefined
      if (limits == null || (limits.primary == null && limits.secondary == null)) continue
      readings.push({ at, limits })
    } else if (payload['type'] === 'task_complete' && limitExceeded(payload['error'])) {
      if (hitAt === null || at > hitAt) hitAt = at
    }
  }
  const newest = (rs: readonly Reading[]): Reading | null =>
    rs.reduce<Reading | null>((a, r) => (a === null || r.at > a.at ? r : a), null)
  return {
    reading: newest(readings),
    hitAt,
    beforeHit: hitAt === null ? null : newest(readings.filter((r) => r.at <= hitAt)),
  }
}

/** `codex_error_info` is a bare string on 0.156.0; an object keyed by it is the same claim. */
function limitExceeded(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const info = (error as { codex_error_info?: unknown }).codex_error_info
  if (info === 'usage_limit_exceeded') return true
  return info !== null && typeof info === 'object' && 'usage_limit_exceeded' in info
}
