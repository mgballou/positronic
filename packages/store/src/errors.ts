/**
 * Typed errors with static factories, modelled on `packages/core/src/errors.ts`
 * (§13.1 of the architectural sensibility). Nothing in this package throws a
 * base error class with a hand-written string.
 *
 * They descend from `CoreError` so a shell can catch one root and still tell
 * the branches apart by `kind`. `store` may import `core` (§8); the reverse
 * would mean a seam had leaked.
 */

import { CoreError } from '@positronic/deciding'

/** Everything this package throws. A store failure is an I/O failure. */
export abstract class StoreError extends CoreError {}

/**
 * An event id is the log's own line number, so it is a whole number from one.
 * Nothing outside this package mints one, which is why this is a programming
 * error rather than a fault the run recovers from.
 */
export class InvalidOrdinal extends StoreError {
  readonly kind = 'invalid-ordinal'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidOrdinal'
  }

  static notWhole(value: number): InvalidOrdinal {
    return new InvalidOrdinal(`An event ordinal must be a whole number, got ${value}.`)
  }

  static belowOne(value: number): InvalidOrdinal {
    return new InvalidOrdinal(`An event ordinal counts from one, got ${value}.`)
  }
}

/**
 * The log's file could not be opened, read or written. §9 makes the file the
 * state, so this is never swallowed and never retried in place: the caller
 * learns the log is gone and stops, rather than running on a record it cannot
 * keep.
 */
export class LogUnavailable extends StoreError {
  readonly kind = 'log-unavailable'
  /** The original filesystem errno, when one was provided. */
  readonly code: string | undefined

  private constructor(message: string, code?: string) {
    super(message)
    this.name = 'LogUnavailable'
    this.code = code
  }

  static cannotOpen(path: string, detail: string, code?: string): LogUnavailable {
    return new LogUnavailable(`The log at ${path} could not be opened: ${detail}`, code)
  }

  static cannotRead(path: string, detail: string, code?: string): LogUnavailable {
    return new LogUnavailable(`The log at ${path} could not be read: ${detail}`, code)
  }

  static cannotWrite(path: string, detail: string, code?: string): LogUnavailable {
    return new LogUnavailable(`The log at ${path} could not be written: ${detail}`, code)
  }
}

/** An append arrived after `close`. The handle is gone; the event is not lost quietly. */
export class LogClosed extends StoreError {
  readonly kind = 'log-closed'

  private constructor(message: string) {
    super(message)
    this.name = 'LogClosed'
  }

  static at(path: string): LogClosed {
    return new LogClosed(`The log at ${path} is closed and takes no more events.`)
  }
}

/** A lane usage record failed the shared append/read validator. */
export class InvalidLaneUsageRecord extends StoreError {
  readonly kind = 'invalid-lane-usage-record'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidLaneUsageRecord'
  }

  static at(path: string, detail: string): InvalidLaneUsageRecord {
    return new InvalidLaneUsageRecord(`The lane usage record for ${path} is invalid: ${detail}.`)
  }
}

/** A stable event id was reused for a different payload, or a correction is unlinked. */
export class LaneUsageConflict extends StoreError {
  readonly kind = 'lane-usage-conflict'

  private constructor(message: string) {
    super(message)
    this.name = 'LaneUsageConflict'
  }

  static sourceEvent(id: string): LaneUsageConflict {
    return new LaneUsageConflict(`Lane usage source event ${JSON.stringify(id)} conflicts with an existing event.`)
  }

  static correction(id: string): LaneUsageConflict {
    return new LaneUsageConflict(`Lane usage correction target ${JSON.stringify(id)} does not exist in this lane.`)
  }
}

/** A lane usage ledger could not be read or durably appended. */
export class LaneUsageUnavailable extends StoreError {
  readonly kind = 'lane-usage-unavailable'
  readonly code: string | undefined

  private constructor(message: string, code?: string) {
    super(message)
    this.name = 'LaneUsageUnavailable'
    this.code = code
  }

  static cannotOpen(path: string, detail: string, code?: string): LaneUsageUnavailable {
    return new LaneUsageUnavailable(`The lane usage ledger at ${path} could not be opened: ${detail}.`, code)
  }

  static cannotRead(path: string, detail: string, code?: string): LaneUsageUnavailable {
    return new LaneUsageUnavailable(`The lane usage ledger at ${path} could not be read: ${detail}.`, code)
  }

  static cannotWrite(path: string, detail: string, code?: string): LaneUsageUnavailable {
    return new LaneUsageUnavailable(`The lane usage ledger at ${path} could not be written: ${detail}.`, code)
  }
}

/** A committed JSONL record failed the same validator used before append. */
export class MalformedLaneUsageRecord extends StoreError {
  readonly kind = 'malformed-lane-usage-record'

  private constructor(message: string) {
    super(message)
    this.name = 'MalformedLaneUsageRecord'
  }

  static at(path: string, line: number, detail: string): MalformedLaneUsageRecord {
    return new MalformedLaneUsageRecord(`The lane usage ledger at ${path} has a malformed record on line ${line}: ${detail}.`)
  }
}
