/**
 * What the repository layer refuses loudly. An unreadable record is never
 * read as an absent one: the next write would make that true, and whatever
 * was in the file would be gone (proposal 008, constraint 2).
 */

/** A file is at the record's path and cannot be read as that record. */
export class RecordUnreadable extends Error {
  override name = 'RecordUnreadable'

  constructor(
    readonly path: string,
    readonly reason: string,
    /** The filesystem errno, when the read itself failed. */
    readonly code?: string,
  ) {
    super(`${path}: record cannot be read: ${reason}. Writing over it would lose what is in it.`)
  }
}

/** A record failed its schema, so it was never written. */
export class RecordRefused extends Error {
  override name = 'RecordRefused'

  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path}: record refused before writing: ${reason}`)
  }
}
