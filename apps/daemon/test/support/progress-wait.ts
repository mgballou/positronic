import { readFile } from 'node:fs/promises'
import type { ChildProcess } from 'node:child_process'

export const WAIT_STALL_MS = 90_000

/**
 * Wait for a condition while the daemon's event logs keep gaining events. Two kinds are not
 * progress: a `went-working` signal, which the daemon writes at least once a minute only while
 * nothing else happens, and a repeated `run.no_room`, which it writes for each waiting row every
 * poll. Counting either, a stuck wait would never stall.
 */
export async function waitForProgress<T>(
  child: ChildProcess,
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  progressFiles: readonly string[],
  description: string,
  stallMs = WAIT_STALL_MS,
): Promise<T> {
  let value = await read()
  let progress = await snapshot(progressFiles)
  let movedAt = Date.now()
  for (;;) {
    if (ready(value)) return value
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Daemon exited ${child.exitCode ?? child.signalCode} while waiting for ${description}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
    const next = await snapshot(progressFiles)
    if (next !== progress) {
      progress = next
      movedAt = Date.now()
    } else if (Date.now() - movedAt >= stallMs) {
      throw new Error(`No progress for ${stallMs}ms while waiting for ${description}`)
    }
  }
}

async function snapshot(paths: readonly string[]): Promise<string> {
  return Promise.all(paths.map(async (path) => {
    const text = await readFile(path, 'utf8').catch(() => '')
    return `${path}:${countProgress(text.split('\n').slice(0, -1))}`
  })).then(parts => parts.join('|'))
}

/** Counts the event lines that are progress: not a `went-working` signal, nor a repeat of an earlier `run.no_room`. */
export function countProgress(lines: readonly string[]): number {
  const seen = new Set<string>()
  let count = 0
  for (const line of lines) {
    const event = parse(line)
    if (event?.kind === 'signal.seen' && event.signal?.kind === 'went-working') continue
    if (event?.kind === 'run.no_room') {
      // The same judgment again, apart from its time and sequence id.
      const key = JSON.stringify(event, (field, value: unknown) => (field === 'at' || field === 'id' ? undefined : value))
      if (seen.has(key)) continue
      seen.add(key)
    }
    count += 1
  }
  return count
}

function parse(line: string): { kind?: unknown; signal?: { kind?: unknown } } | undefined {
  try {
    return JSON.parse(line) as { kind?: unknown; signal?: { kind?: unknown } }
  } catch {
    return undefined
  }
}
