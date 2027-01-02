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
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, stat, symlink, unlink } from 'node:fs/promises'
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

const DRAFT_NAME = /^\.[^/]+\.([1-9][0-9]*)-[0-9a-f]{12}\.tmp$/u
const DRAFT_GRACE_MS = 60 * 60 * 1000

const pidIsGone = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid > 0x7fff_ffff) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return errno(error) === 'ESRCH'
  }
}

/** Sweep abandoned record drafts below a state directory, without following symlinks. */
export const clearAbandonedDrafts = async (root: string): Promise<number> => {
  const cutoff = Date.now() - DRAFT_GRACE_MS
  let removed = 0
  const directories = [root]
  for (let directory = directories.pop(); directory !== undefined; directory = directories.pop()) {
    try {
      if (!(await lstat(directory)).isDirectory()) continue
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) directories.push(path)
        if (!entry.isFile()) continue
        const match = DRAFT_NAME.exec(entry.name)
        // JavaScript's $ can also match before a final newline.
        if (match?.[0] !== entry.name) continue
        try {
          const draft = await lstat(path)
          if (!draft.isFile() || draft.mtimeMs > cutoff || !pidIsGone(Number(match[1]))) continue
          await unlink(path)
          removed++
        } catch (error) {
          if (errno(error) !== 'ENOENT') throw error
        }
      }
    } catch (error) {
      if (errno(error) !== 'ENOENT' && errno(error) !== 'ENOTDIR') throw error
    }
  }
  return removed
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
  const marks = without.map((kind) => Buffer.from(`"kind":${JSON.stringify(kind)}`))
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (thrown: unknown) {
    const code = errno(thrown)
    if (code === 'ENOENT') return null
    throw new RecordUnreadable(path, detail(thrown), code)
  }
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
  const bytes = await readBytes(path)
  if (bytes === null) return null
  const lines = new Map<number, string>()
  for (const kind of kinds) {
    const mark = Buffer.from(JSON.stringify(kind))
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
