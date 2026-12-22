/**
 * **Codex's usage windows, asked of Codex itself.**
 *
 * `codex-sessions.ts` reads what Codex panes write, so it moves only while one
 * runs. With every pane stopped by a limit the newest figure ages past the
 * fifteen minutes admission allows, every start is refused `pool-reading-stale`,
 * and no pane ever starts to write a newer one. This asks instead:
 * `codex app-server`, `account/rateLimits/read`. It opens no session, spends no
 * usage, and answers in about a second with each window's share and the second
 * it resets. Codex signs the call with its own login; the daemon never reads
 * `auth.json`.
 */

import { spawn } from 'node:child_process'

import { instant } from '../../../packages/deciding/src/index.js'
import type { CodexAccountSnapshot, CodexUsagePrint, Instant } from '../../../packages/deciding/src/index.js'

/** A start of `codex` past this is given up, as a pool's reader command is. */
const TIMEOUT_MS = 10_000

/** What the app server printed, as the windows `codexWindowPercent` reads and the limit it states. */
export type CodexAccountReading = CodexUsagePrint & {
  readonly readAt: Instant
  readonly account: CodexAccountSnapshot
  /** Whether the account may not be used now, and when the spent window opens. */
  readonly limit: { readonly spent: boolean; readonly resetsAt: Instant | null }
}

/** Reads the account, or gives back the last answer, a failure included, when it is newer than `maxAgeMs`. */
export type CodexAccountReader = (maxAgeMs: number) => Promise<CodexAccountReading | null>

export function codexAccountReader(options: {
  readonly now: () => number
  /** Asks Codex and gives back the `account/rateLimits/read` result. */
  readonly ask: () => Promise<unknown>
}): CodexAccountReader {
  let last: { readonly at: number; readonly answer: Promise<unknown> } | undefined
  return async (maxAgeMs) => {
    const now = options.now()
    if (last === undefined || now - last.at >= maxAgeMs) last = { at: now, answer: options.ask().catch(() => null) }
    const { at, answer } = last
    // Judged now, not when it was asked: a window that has reset since is no longer spent.
    return accountReadingOf(await answer, instant(at), instant(now))
  }
}

type Window = { readonly used: number; readonly minutes: number | null; readonly resetsAt: number | null }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const epochSeconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e12 ? value : null

function resetCreditsOf(value: unknown, nowSeconds: number): CodexAccountSnapshot['resetCredits'] {
  if (!isRecord(value)) return null
  const count = value['availableCount']
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null
  const expiries = (Array.isArray(value['credits']) ? value['credits'] : []).flatMap((credit: unknown) => {
    if (!isRecord(credit) || credit['status'] !== 'available') return []
    const expiry = epochSeconds(credit['expiresAt'])
    return expiry === null || expiry <= nowSeconds ? [] : [expiry]
  })
  return { availableCount: count, expiresAt: count === 0 || expiries.length === 0 ? null : instant(Math.min(...expiries) * 1000) }
}

function windowOf(value: unknown): Window | null {
  if (!isRecord(value)) return null
  const { usedPercent, windowDurationMins, resetsAt } = value
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) return null
  return {
    used: usedPercent,
    minutes: typeof windowDurationMins === 'number' && Number.isSafeInteger(windowDurationMins) && windowDurationMins > 0 ? windowDurationMins : null,
    resetsAt: epochSeconds(resetsAt),
  }
}

/** `null` when the answer names no window this can read: nothing measured is not zero. */
export function accountReadingOf(result: unknown, readAt: Instant, now: Instant = readAt): CodexAccountReading | null {
  if (!isRecord(result) || !isRecord(result['rateLimits'])) return null
  const limits = result['rateLimits']
  const windows = [windowOf(limits['primary']), windowOf(limits['secondary'])].filter((w) => w !== null)
  if (windows.length === 0) return null

  const nowSeconds = now / 1000
  const live = windows.filter((w) => w.resetsAt === null || w.resetsAt > nowSeconds)
  const full = live.filter((w) => w.used >= 100)
  /** Codex says outright whether the account may be used; the shares only say which window shut it. */
  const allowed = live.length < windows.length ? undefined : result['ordinaryUsageAllowed']
  const reached = live.length === windows.length && limits['rateLimitReachedType'] != null
  const spent = allowed === false || (allowed !== true && (reached || full.length > 0))
  const shut = full.length > 0 ? full : live.filter((w) => w.used === Math.max(...live.map((other) => other.used)))
  const resets = spent ? shut.flatMap((w) => (w.resetsAt === null ? [] : [w.resetsAt])) : []

  return {
    readAt,
    account: {
      readAt,
      planType: typeof limits['planType'] === 'string' && limits['planType'] !== '' ? limits['planType'] : null,
      windows: windows.map((w) => ({
        minutes: w.minutes, percent: w.used, resetsAt: w.resetsAt === null ? null : instant(w.resetsAt * 1000),
      })),
      resetCredits: resetCreditsOf(result['rateLimitResetCredits'], readAt / 1000),
    },
    windows: windows.map((w) => ({
      used_percent: spent && shut.includes(w) ? Math.max(100, w.used) : w.used,
      ...(w.minutes === null ? {} : { window_minutes: w.minutes }),
      ...(w.resetsAt === null ? {} : { resets_at: w.resetsAt }),
      reset: !live.includes(w),
    })),
    limit: { spent, resetsAt: resets.length === 0 ? null : instant(Math.max(...resets) * 1000) },
  }
}

/** Start `codex app-server`, ask for the account's limits, and stop it. Rejects on any failure. */
export function askCodexAccount(env: Readonly<Record<string, string | undefined>>, timeoutMs = TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], { env: { ...env }, stdio: ['pipe', 'pipe', 'ignore'] })
    const settle = (act: () => void) => {
      clearTimeout(timer)
      child.kill()
      act()
    }
    const timer = setTimeout(() => settle(() => reject(new Error('codex app-server did not answer in time'))), timeoutMs)
    child.on('error', (error) => settle(() => reject(error)))
    child.on('exit', () => settle(() => reject(new Error('codex app-server ended before it answered'))))
    child.stdin.on('error', () => undefined)

    const ask = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`)
    let pending = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        let message: unknown
        try { message = JSON.parse(line) } catch { continue }
        if (!isRecord(message) || message['id'] !== 2) continue
        const { result, error } = message
        settle(() => error === undefined ? resolve(result) : reject(new Error(`codex refused the read: ${JSON.stringify(error)}`)))
      }
    })
    ask({ id: 1, method: 'initialize', params: { clientInfo: { name: 'positronic', title: null, version: '0' } } })
    ask({ method: 'initialized' })
    ask({ id: 2, method: 'account/rateLimits/read' })
  })
}
