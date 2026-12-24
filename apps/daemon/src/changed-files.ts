import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import type { FileState, Observation } from '../../../packages/deciding/src/supervision.js'

type Window = { since: number; now: number; checkpoint?: string | undefined }

type Changes = Pick<Observation, 'diff' | 'commits'>

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path !== '..' && !path.startsWith(`..${sep}`)
}

// Only inspect the checked-out tip. Never walk history or fetch missing objects.
async function tip(root: string, window: Window, signal: AbortSignal): Promise<string[]> {
  const git = await lstat(join(root, '.git'))
  if (signal.aborted || (!git.isDirectory() && !git.isFile())) return []
  const { stdout } = await promisify(execFile)('git', ['--no-lazy-fetch', 'log', '-1', '--no-show-signature', '--format=%ct %H'], {
    cwd: root, signal, maxBuffer: 256,
  })
  const [seconds, hash] = stdout.trim().split(' ')
  const at = Number(seconds) * 1000
  return at >= window.since && at <= window.now && hash !== undefined ? [hash] : []
}

async function visit(root: string, directory: string, window: Window, signal: AbortSignal, diff: FileState[]): Promise<void> {
  for await (const entry of await opendir(directory)) {
    if (signal.aborted) return
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const path = join(directory, entry.name)
    // Checkpoints have their own restart-aware clock in checkpointChange.
    if (path === window.checkpoint) continue
    try {
      if (entry.isDirectory()) {
        await visit(root, path, window, signal, diff)
      } else if (entry.isFile()) {
        const file = await lstat(path)
        if (signal.aborted || !file.isFile() || file.mtimeMs < window.since || Math.floor(file.mtimeMs) > window.now) continue
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
        diff.push({ path: relative(root, path), hash: hash.digest('hex') })
      }
    } catch {
      // A disappearing or unreadable entry gives no evidence.
    }
  }
}

/** Bound even a pending filesystem call. Return only complete hashes. */
export async function sweep(folder: string, window: Window, stateDir?: string): Promise<Changes> {
  const diff: FileState[] = []
  let commits: string[] = []
  const controller = new AbortController()
  const { signal } = controller
  const collect = async () => {
    const root = await realpath(folder)
    if (stateDir !== undefined) {
      const state = await realpath(stateDir)
      if (contains(root, state) || contains(state, root)) return
    }
    if (signal.aborted) return
    await Promise.all([
      tip(root, window, signal).then((result) => { commits = result }).catch(() => undefined),
      visit(root, root, window, signal, diff),
    ])
  }
  const timer = setTimeout(() => controller.abort(), 1000)
  try {
    await Promise.race([
      collect().catch(() => undefined),
      new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
    ])
    return { diff: diff.slice(), commits }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** Keep content history across the shorter windows reset by staged supervision. */
export class RowChanges {
  private sampledAt = -Infinity
  private snapshot: Changes = { diff: [], commits: [] }
  private readonly seen = new Set<string>()
  private lastProgress = -Infinity

  constructor(readonly since: number, private readonly checkpoint?: string) {}

  async observe(folder: string, stateDir: string | undefined, now: number, idle: number) {
    if (now - this.sampledAt >= Math.max(1, idle / 4)) {
      this.sampledAt = now
      this.snapshot = await sweep(folder, { since: this.since, now, checkpoint: this.checkpoint }, stateDir)
    }
    const diff = this.snapshot.diff.filter(({ path, hash }) => !this.seen.has(`${path}:${hash}`))
    const commits = this.snapshot.commits.filter((hash) => !this.seen.has(hash))
    for (const file of diff) this.seen.add(`${file.path}:${file.hash}`)
    for (const hash of commits) this.seen.add(hash)
    const advanced = diff.length + commits.length > 0
    if (advanced) this.lastProgress = now
    return { diff, commits, advanced, recent: now - this.lastProgress < idle }
  }
}
