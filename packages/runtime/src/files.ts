/**
 * The file rules every record lives by (ADR 0022, proposal 008).
 *
 * - **A reader sees the old file or the new one, never half of either.** The
 *   new bytes go to a draft beside the record, are synced, and only then
 *   replace it with one rename. The draft sits in the same folder because a
 *   rename across filesystems is not atomic.
 * - **Every draft has its own name.** Process id plus random hex, opened
 *   `wx`, so two writers to one record, in one process or two, never share a
 *   draft. A fixed draft name let one writer rename another's half-written
 *   bytes into place (`analysis/code/cleanup-list.md`, item 2).
 * - **A file that is there and cannot be read raises.** Only a missing file
 *   reads as `null`.
 */

import { randomBytes } from 'node:crypto'
import { link, mkdir, open, readFile, rename, rm, stat, symlink, unlink } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { RecordUnreadable } from './errors.js'

const errno = (thrown: unknown): string | undefined => {
  if (typeof thrown !== 'object' || thrown === null || !('code' in thrown)) return undefined
  const { code } = thrown as { code?: unknown }
  return typeof code === 'string' ? code : undefined
}

const detail = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown))

/** A fresh draft name beside `path`. Dotfiles, so a listing passes over them. */
export const draftFor = (path: string): string => {
  const hex = randomBytes(6).toString('hex')
  return join(dirname(path), `.${basename(path)}.${String(process.pid)}-${hex}.tmp`)
}

/** Write `body` whole to a new draft beside `path` and sync it. Text is UTF-8; bytes go as they are. */
const writeDraft = async (path: string, body: string | Uint8Array): Promise<string> => {
  const draft = draftFor(path)
  const handle = await open(draft, 'wx')
  try {
    await (typeof body === 'string' ? handle.writeFile(body, 'utf8') : handle.writeFile(body))
    await handle.sync()
  } catch (thrown: unknown) {
    await handle.close()
    await rm(draft, { force: true })
    throw thrown
  }
  await handle.close()
  return draft
}

/** Sync the folder so the rename itself survives a crash. */
const syncFolder = async (path: string): Promise<void> => {
  const handle = await open(dirname(path), 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Replace whatever is at `path` with `body`, all at once. */
export const replaceFile = async (path: string, body: string): Promise<void> => {
  const draft = await writeDraft(path, body)
  try {
    await rename(draft, path)
  } catch (thrown: unknown) {
    await rm(draft, { force: true })
    throw thrown
  }
  await syncFolder(path)
}

/** Atomically replace a symlink at `path`, leaving readers on the old or new target. */
export const replaceSymlink = async (path: string, target: string): Promise<void> => {
  const draft = join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  await symlink(target, draft)
  try {
    await rename(draft, path)
  } catch (thrown: unknown) {
    await unlink(draft).catch(() => undefined)
    throw thrown
  }
  await syncFolder(path)
}

/** Put `body` at `path` only if nothing is there. `false` if something was. */
export const createFile = async (path: string, body: string | Uint8Array): Promise<boolean> => {
  const draft = await writeDraft(path, body)
  try {
    await link(draft, path)
  } catch (thrown: unknown) {
    if (errno(thrown) === 'EEXIST') return false
    throw thrown
  } finally {
    await rm(draft, { force: true })
  }
  await syncFolder(path)
  return true
}

/** The bytes at `path`, or `null` if nothing is there. Anything else raises. */
export const readBytes = async (path: string): Promise<Buffer | null> => {
  try {
    return await readFile(path)
  } catch (thrown: unknown) {
    const code = errno(thrown)
    if (code === 'ENOENT') return null
    throw new RecordUnreadable(path, detail(thrown), code)
  }
}

/** The text at `path`, or `null` if nothing is there. Anything else raises. */
export const readText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf8')
  } catch (thrown: unknown) {
    const code = errno(thrown)
    if (code === 'ENOENT') return null
    throw new RecordUnreadable(path, detail(thrown), code)
  }
}

/**
 * A log's lines without those of the given event kinds. A kind is dropped on the bytes, before the
 * line is decoded, so a long log mostly made of them costs little to read. The last line always
 * stays, whatever its kind, so a broken line before it is not taken for a torn final write.
 * `null` when missing.
 */
export const readLogLines = async (path: string, without: readonly string[]): Promise<string[] | null> => {
  const bytes = await readBytes(path)
  return bytes === null ? null : replayLines(bytes, without)
}

function replayLines(bytes: Buffer, without: readonly string[]): string[] {
  const marks = without.map(kind => Buffer.from(`"kind":${JSON.stringify(kind)}`))
  const lines: string[] = []
  let dropped: Buffer | undefined
  for (let start = 0; start < bytes.length;) {
    const found = bytes.indexOf(10, start)
    const end = found < 0 ? bytes.length : found
    const line = bytes.subarray(start, end)
    if (marks.some((mark) => line.includes(mark))) dropped = line
    else {
      const text = line.toString('utf8')
      lines.push(text)
      if (text.trim() !== '') dropped = undefined
    }
    start = end + 1
  }
  if (dropped) lines.push(dropped.toString('utf8'))
  return lines
}

/**
 * Only a log's complete lines that name one of these event kinds, in log order. The kinds are
 * found on the bytes, so a long log costs one pass and only what is picked is decoded. A line
 * may name a kind in another field, so a caller still reads `kind`. `null` when missing.
 */
export const pickLogLines = async (path: string, kinds: readonly string[]): Promise<string[] | null> => {
  const marks = kinds.map(kind => Buffer.from(JSON.stringify(kind)))
  const chunks: string[][] = []
  const present = await visitLogBackwards(path, bytes => {
    const picked = pickLines(bytes, marks)
    if (picked.length > 0) chunks.push(picked)
    return false
  })
  return present ? chunks.reverse().flat() : null
}

const pickLines = (bytes: Buffer, marks: readonly Buffer[]): string[] => {
  const lines = new Map<number, string>()
  for (const mark of marks) {
    for (let found = bytes.indexOf(mark); found >= 0;) {
      const start = found === 0 ? 0 : bytes.lastIndexOf(10, found) + 1
      const end = bytes.indexOf(10, found)
      if (end < 0) break
      if (!lines.has(start)) lines.set(start, bytes.toString('utf8', start, end))
      found = bytes.indexOf(mark, end)
    }
  }
  return [...lines].sort(([a], [b]) => a - b).map(([, line]) => line)
}

type LogEnd = { at?: number; kind?: string }

/** Find the newest committed event and the last matching edge. If the scan has to
 * run from end to start, it can collect reading lines on the same pass.
 */
export async function readLogEnd(path: string, kinds: readonly string[], readings?: readonly string[]): Promise<(LogEnd & { readings?: string[] }) | null> {
  const { inspect, end } = logEndReader(kinds)
  const marks = readings?.map(kind => Buffer.from(JSON.stringify(kind)))
  const picked: string[][] = []
  let reachedStart = false
  let first = true
  const present = await visitLogBackwards(path, (bytes, atStart) => {
    const found = inspect(bytes)
    if (marks && (!first || !found)) {
      const lines = pickLines(bytes, marks)
      if (lines.length) picked.push(lines)
    }
    reachedStart = atStart && !first
    first = false
    return found
  })
  return !present ? null : reachedStart && marks ? { ...end, readings: picked.reverse().flat() } : end
}

/** Replaying a held run already reads its bytes. Inspect its edges from that same read. */
export async function readLogReplay(path: string, without: readonly string[], kinds: readonly string[]) {
  const bytes = await readBytes(path)
  if (bytes === null) return null
  const { inspect, end } = logEndReader(kinds)
  const committed = bytes.subarray(0, bytes.lastIndexOf(10) + 1)
  inspect(committed)
  return { ...end, replay: replayLines(bytes, without) }
}

function logEndReader(kinds: readonly string[]) {
  // JSON.stringify writes these kinds literally, but imported logs may escape a letter.
  const marks = [...kinds.map(kind => Buffer.from(JSON.stringify(kind))), Buffer.from('\\u')]
  const wanted = new Set(kinds)
  const result: { at?: number; kind?: string } = {}
  let dated = false
  function inspect(bytes: Buffer): boolean {
    if (bytes.length === 0) return false
    if (!dated) {
      for (let end = bytes.length - 1; end >= 0;) {
        const before = end === 0 ? -1 : bytes.lastIndexOf(10, end - 1)
        try {
          const event: unknown = JSON.parse(bytes.toString('utf8', before + 1, end))
          if (typeof event === 'object' && event !== null) {
            if ('at' in event && typeof event.at === 'number') result.at = event.at
            dated = true
            break
          }
        } catch { /* A malformed line cannot tell us when the run last wrote. */ }
        end = before
      }
    }
    if (result.kind === undefined) {
      for (const line of pickLines(bytes, marks).reverse()) {
        try {
          const event: unknown = JSON.parse(line)
          if (typeof event === 'object' && event !== null && 'kind' in event &&
            typeof event.kind === 'string' && wanted.has(event.kind)) {
            result.kind = event.kind
            break
          }
        } catch { /* A malformed line is not a run edge. */ }
      }
    }
    return dated && result.kind !== undefined
  }
  return { inspect, end: result }
}

/** Visit blocks of complete JSONL records, newest block first. A true return stops the scan. */
async function visitLogBackwards(path: string, visit: (bytes: Buffer, atStart: boolean) => boolean): Promise<boolean> {
  const newline = Buffer.from('\n')
  let file
  try {
    file = await open(path, 'r')
    let end = (await file.stat()).size
    let committed = false
    // Keep fragments of a line that crosses a block boundary until its beginning is found.
    let fragments: Buffer[] = []
    let step = 64 * 1024
    while (end > 0) {
      const start = Math.max(0, end - step)
      const bytes = Buffer.allocUnsafe(end - start)
      let filled = 0
      while (filled < bytes.length) {
        const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, start + filled)
        if (bytesRead === 0) throw new Error('The log shrank while being read')
        filled += bytesRead
      }
      const last = bytes.lastIndexOf(10)
      end = start
      step = 1024 * 1024
      if (last < 0) {
        if (committed) {
          fragments.push(bytes)
          if (start === 0) visit(Buffer.concat([...fragments.reverse(), newline]), true)
        }
        continue
      }
      if (committed) {
        fragments.push(bytes.subarray(last + 1))
        if (visit(Buffer.concat([...fragments.reverse(), newline]), false)) return true
      }
      const first = start === 0 ? -1 : bytes.indexOf(10)
      if (first < last && visit(bytes.subarray(first + 1, last + 1), start === 0)) return true
      if (start > 0) fragments = [bytes.subarray(0, first)]
      committed = true
    }
    return true
  } catch (thrown: unknown) {
    const code = errno(thrown)
    if (code === 'ENOENT') return false
    throw new RecordUnreadable(path, detail(thrown), code)
  } finally {
    await file?.close()
  }
}

/** The last `size` bytes of a file as text, which may open part way through a line. `null` when missing. */
export const readTail = async (path: string, size: number): Promise<string | null> => {
  let file
  try {
    file = await open(path, 'r')
    const length = (await file.stat()).size
    const bytes = Buffer.alloc(Math.min(size, length))
    const { bytesRead } = await file.read(bytes, 0, bytes.length, length - bytes.length)
    return bytes.toString('utf8', 0, bytesRead)
  } catch (thrown: unknown) {
    const code = errno(thrown)
    if (code === 'ENOENT') return null
    throw new RecordUnreadable(path, detail(thrown), code)
  } finally {
    await file?.close()
  }
}

/**
 * Move `path` into `folder` under its own name, or under `<n>-<name>` with the lowest free `n`
 * when that name is taken, and return where it went. It never replaces a file: the new name is
 * made with a hard link, which fails on a name that exists, and only then is the old one removed.
 * An adopted instance's old engine filed a finished task's record this way
 * (`var/dispatch/done/archive/`). Run again after a crash between the link and the unlink, it
 * finds the link it made and only removes the old name, so a record is never filed twice.
 */
export const fileAway = async (path: string, folder: string): Promise<string> => {
  await mkdir(folder, { recursive: true })
  const name = basename(path)
  const source = await stat(path)
  for (let n = 0; ; n += 1) {
    const target = join(folder, n === 0 ? name : `${n}-${name}`)
    try {
      await link(path, target)
    } catch (thrown: unknown) {
      if (errno(thrown) !== 'EEXIST') throw thrown
      // A filing a crash cut off between the link and the unlink: the name taken is this file.
      if (!await sameFile(target, source)) continue
    }
    await unlink(path)
    await syncFolder(target)
    return target
  }
}

const sameFile = async (path: string, file: Stats): Promise<boolean> => {
  const other = await stat(path)
  return other.dev === file.dev && other.ino === file.ino
}

/**
 * Move `path` into `archive/<group>/`, and never out of `archive`. `group` is
 * text from a record (a run id), so it is not trusted: anything but letters,
 * digits, `_`, `-` and `.` becomes `_`, and a name of dots only becomes `_`
 * whole. The finished path is then checked against the archive folder, so a
 * name this rule did not foresee raises and leaves the file where it was.
 */
export const archiveFile = async (archive: string, group: string, path: string): Promise<string> => {
  const segment = group.replace(/[^A-Za-z0-9._-]/g, '_')
  const folder = resolve(archive, /^\.*$/.test(segment) ? '_' : segment)
  const inside = relative(resolve(archive), folder)
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || inside.includes(sep)) {
    throw new Error(`Archive folder for ${JSON.stringify(group)} would leave ${archive}`)
  }
  await mkdir(folder, { recursive: true })
  const target = join(folder, basename(path))
  await rename(path, target)
  await syncFolder(target)
  return target
}

/** Move an instance tree between sibling names without rewriting its records or logs. */
export const moveDirectory = async (from: string, to: string): Promise<void> => {
  if (dirname(from) !== dirname(to) || !(await stat(from)).isDirectory()) throw new Error('Expected sibling directories')
  await rename(from, to)
  await syncFolder(to)
}
