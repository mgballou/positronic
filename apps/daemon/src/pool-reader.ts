/**
 * **A pool's reader command, run beside the daemon's pass.** A pass waits a moment for an answer and
 * then goes on; the read goes on too, and a later pass takes what it printed.
 */
import { execFile } from 'node:child_process'

import type { Duration, Instant, PoolReaderConfig, PoolRead } from '../../../packages/deciding/src/index.js'
import { instant, mins, poolCreditOf, readPoolPrint, secs } from '../../../packages/deciding/src/index.js'

export const POOL_READER_INTERVAL = mins(5)
/** A reader may probe its provider for a minute and a half. Past this it is killed. */
const POOL_READER_TIMEOUT = mins(2)
/** How long, from the start of a read, a caller waits for it unless it says otherwise. */
export const POOL_READ_WAIT = secs(2)

export type RunCommand = (argv: readonly string[], signal: AbortSignal) => Promise<string | null>

/** `readAt` is the print's own when it can be used, else when the command was run. */
export type PoolReading = PoolRead & { readonly readAt: Instant }

/** An answer that is JSON and cannot be used, and the field at fault. */
export type RefusedPrint = { readonly refused: string }

export type PoolReadOptions = {
  /** A figure from a run that began before this instant is read again. */
  readonly since?: Instant
  readonly waitMs?: number
}

type Answer = { readonly at: Instant; readonly received: Instant; readonly stdout: string | null }
type Running = {
  readonly answer: Promise<Answer>
  /** Wall-clock start: the wait is real time, whatever clock the daemon is given. */
  readonly began: number
  readonly stop: AbortController
  readonly holders: Set<object>
}

/** Reads in flight. One process never runs a command twice at once, whichever session asked. */
const running = new Map<string, Running>()
const scopedAnswers = new Map<string, { holders: number; readonly kept: Map<string, Answer> }>()

export function readerCommand(cwd: string, limit: Duration = POOL_READER_TIMEOUT): RunCommand {
  return (argv, signal) => new Promise((resolve) => {
    const [program, ...args] = argv
    if (program === undefined) return resolve(null)
    const child = execFile(program, args, {
      cwd, timeout: Number(limit), killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    }, (error, stdout) => resolve(error === null ? stdout : null))
    signal.addEventListener('abort', () => {
      // A process the reader started may hold the pipes open; do not wait on it.
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.kill('SIGKILL')
    }, { once: true })
  })
}

/**
 * Keeps each command's answer, a failure too, so one unavailable provider is not polled every tick.
 * `read` answers `'pending'` while a command is still running and nothing usable is kept.
 */
export function poolWindowReader(
  run: RunCommand,
  now: () => Instant,
  settings: { readonly scope?: string; readonly interval?: number } = {},
): {
  readonly read: (reader: PoolReaderConfig, options?: PoolReadOptions) => Promise<PoolReading | RefusedPrint | null | 'pending'>
  readonly readCredit: (reader: PoolReaderConfig) => Promise<{ readonly leftUsd: number | null; readonly readAt: Instant } | 'pending'>
  /** Stops every command no other session still waits on, and runs no more. */
  readonly close: () => void
} {
  const interval = settings.interval ?? POOL_READER_INTERVAL
  const holder = {}
  const { scope } = settings
  const cache = (scope === undefined ? undefined : scopedAnswers.get(scope)) ?? { holders: 0, kept: new Map<string, Answer>() }
  if (scope !== undefined) scopedAnswers.set(scope, cache)
  cache.holders += 1
  const { kept } = cache
  let closed = false

  const start = (key: string, argv: readonly string[]): Running => {
    const stop = new AbortController()
    const at = now()
    const answer = run(argv, stop.signal)
      .then((stdout) => ({ at, received: now(), stdout }), () => ({ at, received: now(), stdout: null }))
      .finally(() => { if (running.get(key)?.stop === stop) running.delete(key) })
    const flight = { answer, began: Date.now(), stop, holders: new Set<object>() }
    running.set(key, flight)
    return flight
  }

  const readAnswer = async (reader: PoolReaderConfig, options: PoolReadOptions = {}): Promise<Answer | 'pending'> => {
    if (closed) return 'pending'
    const { since, waitMs = Number(POOL_READ_WAIT) } = options
    const outdated = (answer: Answer): boolean => since !== undefined && answer.at < since
    const key = JSON.stringify([settings.scope ?? null, reader.command])
    const usable = (): Answer | undefined => {
      const answer = kept.get(key)
      return answer === undefined || outdated(answer) ? undefined : answer
    }
    const previous = usable()
    if (previous !== undefined && now() - previous.at < interval) return previous

    const flight = running.get(key) ?? start(key, reader.command)
    if (!flight.holders.has(holder)) {
      flight.holders.add(holder)
      void flight.answer.then((answer) => kept.set(key, answer))
    }
    let timer: NodeJS.Timeout | undefined
    const answer = await Promise.race([
      flight.answer,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, flight.began + waitMs - Date.now()), undefined)
      }),
    ])
    clearTimeout(timer)
    if (answer === undefined) return usable() ?? 'pending'
    // A run that began before `since` was joined, not started here: the next call runs a new one.
    return outdated(answer) ? 'pending' : answer
  }

  return {
    async read(reader, options) {
      if (closed) return null
      const answer = await readAnswer(reader, options)
      return answer === 'pending' ? answer : readingOf(answer.stdout, answer.at, answer.received)
    },
    async readCredit(reader) {
      const answer = await readAnswer(reader)
      if (answer === 'pending') return answer
      return { leftUsd: creditOf(answer.stdout), readAt: answer.at }
    },
    close() {
      if (closed) return
      closed = true
      cache.holders -= 1
      if (scope !== undefined && cache.holders === 0) scopedAnswers.delete(scope)
      for (const [key, flight] of running) {
        if (!flight.holders.delete(holder) || flight.holders.size > 0) continue
        running.delete(key)
        flight.stop.abort()
      }
    },
  }
}

/** What a run printed, or `null` when it failed or printed no JSON. A `readAt` later than the answer's arrival cannot be right. */
function readingOf(stdout: string | null, ranAt: Instant, received: Instant): PoolReading | RefusedPrint | null {
  if (stdout === null) return null
  try {
    const print = readPoolPrint(JSON.parse(stdout) as unknown)
    if (print.kind === 'refused') return { refused: print.why }
    const { read } = print
    return { ...read, readAt: instant(read.readAt !== undefined && read.readAt <= received ? read.readAt : ranAt) }
  } catch {
    return null
  }
}

/** A meter that prints no usable JSON has no balance. */
function creditOf(stdout: string | null): number | null {
  if (stdout === null) return null
  try {
    return poolCreditOf(JSON.parse(stdout) as unknown)
  } catch {
    return null
  }
}
