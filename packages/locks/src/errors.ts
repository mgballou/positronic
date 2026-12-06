/**
 * What a lock refuses loudly. A lock file this engine cannot read is never
 * passed over as free: an engine on another format may hold it (ADR 0018).
 */

/** The file at a lock path is in an older or unknown format. */
export class LockFormatRefused extends Error {
  override name = 'LockFormatRefused'

  constructor(
    readonly path: string,
    readonly found: string,
    readonly expected: number,
  ) {
    super(
      `${path}: lock format ${found} is not format ${String(expected)}. ` +
        'An engine on another format may hold it, so it is refused, not ignored.',
    )
  }
}

/** The file is in this format but does not match the record. */
export class LockUnreadable extends Error {
  override name = 'LockUnreadable'

  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path}: lock file does not match the lock record: ${reason}`)
  }
}

/** A resource name or sub-lock path this package will not turn into a file. */
export class LockNameRefused extends Error {
  override name = 'LockNameRefused'

  constructor(
    readonly given: string,
    readonly reason: string,
  ) {
    super(`lock name ${JSON.stringify(given)} refused: ${reason}`)
  }
}

/** Every level of takeover lock was held by a dead process. */
export class LockTakeoverExhausted extends Error {
  override name = 'LockTakeoverExhausted'

  constructor(readonly path: string) {
    super(`${path}: every takeover level is held by a dead process; clear it by hand`)
  }
}
