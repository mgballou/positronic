import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import type { FileState, LoggedProgressSignal, Observation } from '../../../packages/deciding/src/supervision.js'

type Window = {
  since: number
  now: number
  checkpoint?: string | undefined
  otherFolders?: readonly string[]
}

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
      } else if (entry.isFile() && !entry.name.toLowerCase().endsWith('.log')) {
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
    for (const folder of new Set(window.otherFolders)) {
      if (signal.aborted) return
      const other = await realpath(folder).catch(() => null)
      if (other !== null && (contains(root, other) || contains(other, root))) return
    }
    const checkpoint = window.checkpoint === undefined
      ? undefined : await realpath(window.checkpoint).catch(() => window.checkpoint)
    if (signal.aborted) return
    await Promise.all([
      tip(root, window, signal).then((result) => { commits = result }).catch(() => undefined),
      visit(root, root, { ...window, checkpoint }, signal, diff),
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

type SampledProgress = ReadonlyArray<{ readonly at: number; readonly signal: LoggedProgressSignal }>

/** Keep sampled versions across staged prompts and restore them from the run log. */
export class RowChanges {
  private readonly seenFiles = new Set<string>()
  private readonly seenCommits = new Set<string>()
  private lastProgress = -Infinity

  constructor(readonly since: number, history: SampledProgress) {
    for (const { at, signal } of history) {
      if (signal.kind === 'new-diff-ground') this.seenFiles.add(signal.evidence)
      else if (signal.kind === 'new-commit') this.seenCommits.add(signal.evidence)
      else continue
      this.lastProgress = Math.max(this.lastProgress, at)
    }
  }

  async observe(folder: string, stateDir: string | undefined, window: Window, idle: number) {
    const { now } = window
    let diff: FileState[] = []
    let commits: string[] = []
    // Only successful progress earns a cooldown. Empty or repeated samples
    // must let the next observation see the first edit before staging a prompt.
    if (now - this.lastProgress >= Math.max(1, idle / 4)) {
      const snapshot = await sweep(folder, window, stateDir)
      diff = snapshot.diff.filter(({ path, hash }) => !this.seenFiles.has(`${path}:${hash}`))
      commits = snapshot.commits.filter((hash) => !this.seenCommits.has(hash))
    }
    const advanced = diff.length + commits.length > 0
    return { diff, commits, advanced, recent: advanced || now - this.lastProgress < idle }
  }

  remember({ diff, commits }: Changes, now: number): void {
    for (const file of diff) this.seenFiles.add(`${file.path}:${file.hash}`)
    for (const hash of commits) this.seenCommits.add(hash)
    this.lastProgress = now
  }
}
