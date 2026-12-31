/**
 * §9 — the log is the state. One append-only JSONL file per run, at
 * `<root>/runs/<run>/log.jsonl`.
 *
 * **Crash recovery is not a special case.** `open` is the only way in, and it
 * is the same call whether the directory is empty, whether a previous process
 * wrote a thousand events and exited cleanly, or whether it died mid-write.
 * Start, replay, resume: the path after a crash is the path at boot, and there
 * is no recovery branch in this file to get it wrong.
 *
 * **No snapshot is built here, deliberately.** §9 allows one as an
 * optimisation that may be deleted at any time without loss, and the way to
 * keep that promise cheap is not to have made one yet. `replay` folds the
 * whole file every time. When a snapshot is worth it, it goes beside this
 * class and not inside it: `replay` already takes a whole `RunState` as its
 * seed, so a snapshot loader is *"read the snapshot, replay the lines after
 * it"* — and deleting the snapshot leaves *"replay every line"*, which is what
 * happens today. Until then, the run directory holds exactly one file, and
 * `test/file-event-log.test.ts` asserts that it does.
 */

import { mkdir, open as openFile, readFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { constants, statSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, join } from 'node:path'

import { absPath, isEventKind, replayLines } from '@positronic/deciding'
import type { AbsPath, Event, EventDraft, RunId, RunState } from '@positronic/deciding'

import { sequentialEventId, stamp } from './event-id.js'
import type { EventLog } from './event-log.js'
import { LogClosed, LogUnavailable } from './errors.js'

/** The byte a record ends with, and the only place one ever ends. */
const NEWLINE = 0x0a

const IGNORE = (): undefined => undefined

/**
 * What a scan of the bytes already on disk found: where the last committed
 * record ends, how many there are, and whether anything followed it.
 */
type Committed = {
  readonly bytes: number
  readonly records: number
  readonly uncommittedTail: boolean
}

export class FileEventLog implements EventLog {
  readonly #path: AbsPath
  readonly #droppedTail: boolean
  /** The file the handle holds, which a rename or a removal can part from `#path`. */
  readonly #file: BigIntStats
  #handle: FileHandle | null
  #appended: number
  #inFlight: Promise<unknown> = Promise.resolve()

  private constructor(path: AbsPath, handle: FileHandle, file: BigIntStats, appended: number, dropped: boolean) {
    this.#path = path
    this.#file = file
    this.#handle = handle
    this.#appended = appended
    this.#droppedTail = dropped
  }

  /** §9's path, built in one place so nothing else has to know the shape. */
  static pathFor(root: AbsPath, run: RunId): AbsPath {
    return absPath(join(root, 'runs', run, 'log.jsonl'))
  }

  /**
   * Open the run's log. Pass `create: false` when the run already has a log.
   *
   * `root` is the named instance's state directory. §9 writes the path relative and
   * names no owner for the root, so it is an argument rather than a guess —
   * which is also what lets a test put a log under a temporary directory.
   */
  static async open(
    root: AbsPath,
    run: RunId,
    { create = true }: { readonly create?: boolean } = {},
  ): Promise<FileEventLog> {
    return FileEventLog.#openAt(FileEventLog.pathFor(root, run), create)
  }

  /** Recover the writer only if the path still leads to the same file. */
  reopen(): Promise<FileEventLog> {
    return FileEventLog.#openAt(this.#path, false, this.#file)
  }

  static async #openAt(path: AbsPath, create: boolean, previous?: BigIntStats): Promise<FileEventLog> {
    const directory = dirname(path)
    let handle: FileHandle
    try {
      if (create) await mkdir(directory, { recursive: true })
      const flags = constants.O_RDWR | constants.O_APPEND | (create ? constants.O_CREAT : 0)
      handle = await openFile(path, flags)
    } catch (cause) {
      throw LogUnavailable.cannotOpen(path, detailOf(cause), codeOf(cause))
    }

    try {
      // Counting and repairing must use the same file that will receive appends.
      const file = await handle.stat({ bigint: true })
      if (previous !== undefined && !sameFile(previous, file)) {
        throw LogUnavailable.cannotOpen(path, 'another file has taken its place')
      }
      const committed = scan(await handle.readFile())
      const log = new FileEventLog(path, handle, file, committed.records, committed.uncommittedTail)
      if (committed.uncommittedTail) {
        log.#requireFileAtPath()
        await log.#dropUncommittedTail(committed.bytes)
      }
      await log.#syncDirectory(directory)
      log.#requireFileAtPath()
      return log
    } catch (cause) {
      await handle.close().catch(IGNORE)
      if (cause instanceof LogUnavailable) throw cause
      throw LogUnavailable.cannotOpen(path, detailOf(cause), codeOf(cause))
    }
  }

  append(draft: EventDraft): Promise<Event> {
    /**
     * Appends are serialised. The ordinal is read, the line is written and the
     * counter is advanced as one step, so two overlapping callers cannot mint
     * the same id or land their lines out of order. A rejected append breaks
     * its own caller and not the chain behind it.
     */
    const next = this.#inFlight.then(() => this.#appendOne(draft))
    this.#inFlight = next.then(IGNORE, IGNORE)
    return next
  }

  async replay(seed: RunState): Promise<RunState> {
    const raw = await bytesAt(this.#path)
    const state = replayLines(raw.toString('utf8').split('\n'), seed)
    /**
     * §9 requires the drop to be *recorded*, and `open` has already taken the
     * partial bytes away so the file can be appended to again. Carrying the
     * flag forward is what keeps the record from being erased by the repair.
     */
    return this.#droppedTail ? { ...state, droppedTail: true } : state
  }

  /** Read valid sibling records while making malformed lines and future event kinds visible to the caller. */
  async replaySkippingMalformed(
    seed: RunState,
    onMalformed: (line: number) => void,
    onUnknownKind: (line: number, kind: string) => void = () => undefined,
  ): Promise<RunState> {
    const lines = (await bytesAt(this.#path)).toString('utf8').split('\n')
    const valid: string[] = []
    for (const [index, line] of lines.entries()) {
      if (line.trim() === '') continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isUnknownKind(parsed)) onUnknownKind(index + 1, parsed.kind)
        else if (isEvent(parsed)) valid.push(line)
        else onMalformed(index + 1)
      } catch { onMalformed(index + 1) }
    }
    const state = replayLines(valid, seed)
    return this.#droppedTail ? { ...state, droppedTail: true } : state
  }

  async events(onMalformed?: (line: number) => void): Promise<readonly Event[]> {
    return eventsIn((await bytesAt(this.#path)).toString('utf8'), onMalformed)
  }

  /** Inspect a run's committed records without creating the log or repairing its tail. */
  static async readEvents(root: AbsPath, run: RunId): Promise<readonly Event[]> {
    const raw = (await bytesAt(FileEventLog.pathFor(root, run))).toString('utf8')
    return eventsIn(raw.slice(0, raw.lastIndexOf('\n') + 1))
  }

  /**
   * Flush buffered writes on the open log descriptor to disk. Used by recovery
   * layers after reopening a file whose complete tail line survived a failed
   * `sync()`. Writes no records and preserves the append-only contract.
   */
  sync(): Promise<void> {
    const next = this.#inFlight.then(() => this.#syncHandle())
    this.#inFlight = next.then(IGNORE, IGNORE)
    return next
  }

  /**
   * Finish what is in flight, then let the descriptor go. Idempotent.
   *
   * It writes no footer and flushes nothing `append` has not already fsynced,
   * so a process that dies without ever calling it leaves exactly the bytes a
   * clean shutdown would have left. That is the other half of *crash recovery
   * is not a special case*: there is no clean-shutdown step to have missed.
   */
  async close(): Promise<void> {
    await this.#inFlight
    const handle = this.#handle
    if (handle === null) return
    this.#handle = null
    await handle.close()
  }

  get path(): AbsPath {
    return this.#path
  }

  /** Check whether a cached prefix ends at a JSONL record boundary. */
  async hasRecordBoundary(offset: bigint): Promise<boolean> {
    if (offset === 0n) return true
    const handle = await openFile(this.#path, 'r')
    try {
      const buffer = Buffer.alloc(1)
      const { bytesRead } = await handle.read(buffer, 0, 1, offset - 1n)
      return bytesRead === 1 && buffer[0] === NEWLINE
    } finally {
      await handle.close()
    }
  }

  /** §9 — whether opening this log dropped a truncated final line. */
  get droppedTail(): boolean {
    return this.#droppedTail
  }

  /** Records on disk, so the next id is `appended + 1`. */
  get appended(): number {
    return this.#appended
  }

  async #appendOne(draft: EventDraft): Promise<Event> {
    const handle = this.#handle
    if (handle === null) throw LogClosed.at(this.#path)

    const event = stamp(draft, sequentialEventId(this.#appended + 1))
    /**
     * `JSON.stringify` escapes a newline inside a string as two characters, so
     * the byte written here is the only 0x0a the record can contain. That is
     * what lets `scan` find the end of the last committed record by looking
     * for one byte, with no parsing.
     */
    const line = `${JSON.stringify(event)}\n`

    /**
     * The handle is opened once and every append is one `write` then one
     * `sync` — `fsync(2)`, not a flush into the kernel's page cache.
     *
     * It costs a disk round trip per event: sub-millisecond on an SSD, some
     * milliseconds on anything slower, and it is not amortised, so a tick that
     * emits eight events pays it eight times. It is paid because §9 is the
     * entire recovery story. The daemon acts on what it has appended — it
     * starts an agent, spends a window, answers an escalation — and a write
     * sitting in the page cache when the machine loses power is a write the
     * log does not have. Replay would then rebuild a past in which that never
     * happened, and the daemon would do it again: start the agent twice, spend
     * the window twice. Milliseconds are the cheapest price that condition has.
     *
     * Keeping the handle open saves the open and the close that `appendFile`
     * per event would pay, for the same durability. It costs one `stat`: the
     * handle outlives a rename or a removal, so a write can succeed into a
     * file that no reader opens.
     */
    try {
      await handle.write(line, null, 'utf8')
      await handle.sync()
    } catch (cause) {
      throw LogUnavailable.cannotWrite(this.#path, detailOf(cause), codeOf(cause))
    }
    // After the sync, so a file moved while it ran is caught too.
    this.#requireFileAtPath()

    this.#appended += 1
    return event
  }

  /** Synchronous because a `stat` takes microseconds, and the hop to a worker thread several times that. */
  #requireFileAtPath(): void {
    let found: BigIntStats
    try {
      found = statSync(this.#path, { bigint: true })
    } catch (cause) {
      throw LogUnavailable.cannotWrite(this.#path, detailOf(cause), codeOf(cause))
    }
    if (!sameFile(found, this.#file)) {
      throw LogUnavailable.cannotWrite(this.#path, 'another file has taken its place')
    }
  }

  async #syncHandle(): Promise<void> {
    const handle = this.#handle
    if (handle === null) throw LogClosed.at(this.#path)
    try {
      await handle.sync()
    } catch (cause) {
      throw LogUnavailable.cannotWrite(this.#path, detailOf(cause), codeOf(cause))
    }
    this.#requireFileAtPath()
  }

  /**
   * A record is committed when its newline is on disk. Bytes after the last
   * newline are half of a write that a crash interrupted; they are not an
   * event, they were never an event, and appending after them would fuse them
   * to the next record and make a malformed line that is no longer last —
   * which §9 treats as real corruption rather than an expected truncation.
   *
   * Removing them rewrites no history: every complete record keeps its bytes,
   * its id and its place.
   */
  async #dropUncommittedTail(bytes: number): Promise<void> {
    const handle = this.#handle
    if (handle === null) throw LogClosed.at(this.#path)
    try {
      await handle.truncate(bytes)
      await handle.sync()
    } catch (cause) {
      throw LogUnavailable.cannotWrite(this.#path, detailOf(cause), codeOf(cause))
    }
  }

  /**
   * A file's bytes surviving is not the same as its *name* surviving: the
   * directory entry lives in the parent's own metadata. One fsync of the
   * parent at open pays for that once rather than per append.
   */
  async #syncDirectory(directory: string): Promise<void> {
    let handle: FileHandle
    try {
      handle = await openFile(directory, 'r')
    } catch (cause) {
      throw LogUnavailable.cannotOpen(this.#path, detailOf(cause), codeOf(cause))
    }
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function eventsIn(text: string, onMalformed?: (line: number) => void): readonly Event[] {
  const events: Event[] = []
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch {
      onMalformed?.(index + 1)
      continue
    }
    if (isEvent(parsed)) events.push(parsed)
  }
  return events
}

function isUnknownKind(value: unknown): value is { readonly kind: string } {
  return typeof value === 'object' && value !== null && 'kind' in value &&
    typeof value.kind === 'string' && !isEventKind(value.kind)
}

/** Read a live log snapshot without opening it for append or consuming a torn tail. */
export function committedEvents(text: string): readonly Event[] {
  return text.split('\n').slice(0, -1).flatMap(line => {
    if (!line.trim()) return []
    try {
      const parsed: unknown = JSON.parse(line)
      if (isEvent(parsed)) return [parsed]
    } catch { /* Report the problem without exposing the record. */ }
    throw new Error('cannot verify lane admissions from a malformed committed event')
  })
}

function isEvent(value: unknown): value is Event {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    typeof value.kind === 'string'
  )
}

/** The file's bytes, or none if the run has not written its first event yet. */
async function bytesAt(path: AbsPath): Promise<Buffer> {
  try {
    return await readFile(path)
  } catch (cause) {
    if (isMissing(cause)) return Buffer.alloc(0)
    throw LogUnavailable.cannotRead(path, detailOf(cause), codeOf(cause))
  }
}

/** Whatever the platform threw, reduced to one line, with no `any` on the path. */
function detailOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return typeof cause === 'string' ? cause : JSON.stringify(cause)
}

function isMissing(cause: unknown): boolean {
  return codeOf(cause) === 'ENOENT'
}

function codeOf(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined
  return typeof cause.code === 'string' ? cause.code : undefined
}

function scan(raw: Buffer): Committed {
  const bytes = raw.lastIndexOf(NEWLINE) + 1
  const text = raw.subarray(0, bytes).toString('utf8')
  return {
    bytes,
    records: text.split('\n').filter((line) => line.trim() !== '').length,
    uncommittedTail: bytes < raw.length,
  }
}
