import type { Event, EventDraft, Instant, RunState } from '../../../packages/deciding/src/index.js'
import { duration, instant } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { LogUnavailable } from '../../../packages/store/src/errors.js'

type ReopenableEventLog = EventLog & {
  readonly path: string
  readonly appended?: number
  sync?(): Promise<void>
  close(): Promise<void>
}

export type HeldLogOptions = {
  readonly sleep?: (milliseconds: number) => Promise<void>
  readonly now?: () => number
  readonly initialBackoffMs?: number
  readonly maximumBackoffMs?: number
  /** Reopen the file log so its open-time scan removes any incomplete tail. */
  readonly reopen?: () => Promise<ReopenableEventLog>
}

type PendingAppend = {
  readonly draft: EventDraft
  readonly resolve: (event: Event) => void
  readonly reject: (error: unknown) => void
}

type UnconfirmedAttempt = {
  readonly draft: EventDraft
  readonly countBefore: number
}

const sleepFor = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

function isDiskFull(error: unknown): error is LogUnavailable {
  return error instanceof LogUnavailable && error.code === 'ENOSPC'
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => sameJsonValue(item, right[index]))
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftEntries = Object.entries(left as Record<string, unknown>)
    const rightObject = right as Record<string, unknown>
    const rightKeys = Object.keys(rightObject)
    if (leftEntries.length !== rightKeys.length) return false
    return leftEntries.every(([key, value]) => Object.hasOwn(rightObject, key) && sameJsonValue(value, rightObject[key]))
  }
  return false
}

function draftMatchesEvent(draft: EventDraft, event: Event): boolean {
  const expected: unknown = JSON.parse(JSON.stringify({ ...draft, id: event.id }))
  return sameJsonValue(expected, event)
}

/** Keep failed daemon appends in arrival order until the log accepts writes again. */
export class HeldEventLog implements EventLog {
  #log: ReopenableEventLog
  readonly #sleep: (milliseconds: number) => Promise<void>
  readonly #now: () => number
  readonly #initialBackoffMs: number
  readonly #maximumBackoffMs: number
  readonly #reopen: (() => Promise<ReopenableEventLog>) | undefined
  readonly #pending: PendingAppend[] = []
  readonly #afterRecovery: PendingAppend[] = []
  #fullSince: Instant | null = null
  #unconfirmed: UnconfirmedAttempt | null = null
  #draining = false
  #closing = false
  #closingRecovery = false
  #needsReopen = false

  constructor(log: ReopenableEventLog, options: HeldLogOptions = {}) {
    this.#log = log
    this.#sleep = options.sleep ?? sleepFor
    this.#now = options.now ?? Date.now
    this.#initialBackoffMs = options.initialBackoffMs ?? 1_000
    this.#maximumBackoffMs = options.maximumBackoffMs ?? 60_000
    this.#reopen = options.reopen
  }

  append(draft: EventDraft): Promise<Event> {
    return new Promise((resolve, reject) => {
      const request = { draft, resolve, reject }
      if (this.#closingRecovery) this.#afterRecovery.push(request)
      else this.#pending.push(request)
      this.#startDrain()
    })
  }

  /** A shutdown diagnostic can use an idle writer once without entering recovery. */
  async appendFault(draft: EventDraft, ownsRun: () => Promise<boolean>): Promise<void> {
    if (this.#closing || this.#draining || this.#needsReopen) return
    this.#draining = true
    try {
      if (await ownsRun()) {
        try {
          await this.#appendOnce(draft)
        } catch { /* best effort only */ }
      }
    } finally {
      this.#draining = false
      if (this.#pending.length > 0) this.#startDrain()
    }
  }

  events(): Promise<readonly Event[]> {
    return this.#log.events()
  }

  replay(seed: RunState): Promise<RunState> {
    return this.#log.replay(seed)
  }

  get path(): string {
    return this.#log.path
  }

  async close(): Promise<void> {
    this.#closing = true
    await this.#waitForDrain()
    await this.#log.close()
  }

  #startDrain(): void {
    if (this.#draining) return
    this.#draining = true
    void this.#drain()
  }

  async #drain(): Promise<void> {
    try {
      while (this.#pending.length > 0 || this.#fullSince !== null) {
        if (this.#fullSince === null) {
          const request = this.#pending[0]
          if (request === undefined) continue
          await this.#reopenIfNeeded()
          const countBefore = await this.#committedCount()
          try {
            const event = await this.#appendOnce(request.draft)
            this.#pending.shift()
            request.resolve(event)
            continue
          } catch (error) {
            if (!isDiskFull(error)) {
              this.#pending.shift()
              request.reject(error)
              continue
            }
            this.#fullSince = instant(this.#now())
            this.#unconfirmed = { draft: request.draft, countBefore }
          }
        }

        await this.#recoverDiskFull()
      }
    } catch (error) {
      this.#rejectPending(error)
      this.#fullSince = null
      this.#unconfirmed = null
    } finally {
      this.#draining = false
      if (this.#pending.length > 0 || this.#fullSince !== null) this.#startDrain()
    }
  }

  async #recoverDiskFull(): Promise<void> {
    const since = this.#fullSince
    if (since === null) return

    const flushed: Array<{ readonly request: PendingAppend; readonly event: Event }> = []
    let delay = this.#initialBackoffMs
    let waited = false
    try {
      if (this.#unconfirmed !== null) {
        const settled = await this.#settleInitialUnconfirmed(this.#unconfirmed, delay)
        this.#unconfirmed = null
        delay = settled.delay
        waited = true
        if (settled.event !== null) {
          const request = this.#pending.shift()
          if (request !== undefined) flushed.push({ request, event: settled.event })
        }
      }

      delay = (await this.#appendUntilAccepted(
        () => ({ kind: 'disk.full', at: instant(this.#now()), since }), delay, !waited,
      )).delay

      while (this.#pending.length > 0) {
        const request = this.#pending[0]
        if (request === undefined) continue
        const result = await this.#appendUntilAccepted(request.draft, delay)
        this.#pending.shift()
        flushed.push({ request, event: result.event })
        delay = result.delay
      }

      // New calls from here belong after the recovery marker, even while it is
      // being durably written.
      this.#closingRecovery = true
      try {
        await this.#appendUntilAccepted(() => {
          const at = instant(this.#now())
          return { kind: 'disk.recovered', at, duration: duration(Math.max(0, at - since)) }
        }, delay)
      } finally {
        this.#closingRecovery = false
      }

      this.#fullSince = null
      this.#pending.push(...this.#afterRecovery.splice(0))
    } finally {
      for (const item of flushed) item.request.resolve(item.event)
    }
  }

  async #settleInitialUnconfirmed(
    attempt: UnconfirmedAttempt,
    initialDelay: number,
  ): Promise<{ readonly event: Event | null; readonly delay: number }> {
    let delay = initialDelay
    while (true) {
      await this.#sleep(delay)
      try {
        await this.#reopenIfNeeded()
        return { event: await this.#confirmUnconfirmed(attempt), delay }
      } catch (error) {
        if (!isDiskFull(error)) throw error
        this.#needsReopen = true
        delay = this.#nextDelay(delay)
      }
    }
  }

  async #appendUntilAccepted(
    draft: EventDraft | (() => EventDraft),
    initialDelay: number,
    waitBeforeFirstAttempt = false,
  ): Promise<{ readonly event: Event; readonly delay: number }> {
    let delay = initialDelay
    let retrying = waitBeforeFirstAttempt
    let pendingAttempt: UnconfirmedAttempt | null = null
    while (true) {
      if (retrying) await this.#sleep(delay)
      try {
        await this.#reopenIfNeeded()
        if (pendingAttempt !== null) {
          const committed = await this.#confirmUnconfirmed(pendingAttempt)
          if (committed !== null) return { event: committed, delay }
          pendingAttempt = null
        }
        const candidate = typeof draft === 'function' ? draft() : draft
        pendingAttempt = { draft: candidate, countBefore: await this.#committedCount() }
        return { event: await this.#appendOnce(candidate), delay }
      } catch (error) {
        if (!isDiskFull(error)) throw error
        this.#needsReopen = true
        delay = this.#nextDelay(delay)
        retrying = true
      }
    }
  }

  async #appendOnce(draft: EventDraft): Promise<Event> {
    try {
      return await this.#log.append(draft)
    } catch (error) {
      // A failed write or sync can leave an incomplete tail or an uncounted record.
      this.#needsReopen = true
      throw error
    }
  }

  async #committedCount(): Promise<number> {
    if (typeof this.#log.appended === 'number') return this.#log.appended
    return (await this.#log.events()).length
  }

  async #confirmUnconfirmed(attempt: UnconfirmedAttempt): Promise<Event | null> {
    const events = await this.#log.events()
    const landed = events.length === attempt.countBefore + 1 ? events[attempt.countBefore] : undefined
    if (landed === undefined || !draftMatchesEvent(attempt.draft, landed)) return null
    await this.#log.sync?.()
    return landed
  }

  #nextDelay(delay: number): number {
    return Math.min(delay * 2, this.#maximumBackoffMs)
  }

  #rejectPending(error: unknown): void {
    for (const request of this.#pending.splice(0)) request.reject(error)
    for (const request of this.#afterRecovery.splice(0)) request.reject(error)
  }

  async #reopenIfNeeded(): Promise<void> {
    if (!this.#needsReopen) return
    if (this.#reopen === undefined) {
      this.#needsReopen = false
      return
    }
    // Keep the old handle until verification so its inode cannot be reused.
    const previous = this.#log
    this.#log = await this.#reopen()
    this.#needsReopen = false
    await previous.close()
  }

  async #waitForDrain(): Promise<void> {
    while (this.#draining || this.#pending.length > 0 || this.#fullSince !== null) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }
}

export function holdEventLog(
  log: ReopenableEventLog,
  options?: HeldLogOptions,
): HeldEventLog {
  return new HeldEventLog(log, options)
}
