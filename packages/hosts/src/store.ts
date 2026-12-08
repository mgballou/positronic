import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { readText, replaceFile } from '@positronic/runtime'

import type { Multiplexer } from './panes.js'
import type { MemoryReading } from './placement.js'

/** One row's agent and where it is. Kept on this machine, so a restarted daemon finds it again. */
export type Placed = {
  readonly task: string
  readonly host: string
  readonly startedAt: number
  /** The row's folder here, and the top of its checkout. */
  readonly localCwd: string
  readonly localTop: string
  readonly branch: string | null
  readonly mux: Multiplexer | null
  /** The pane on the host; null until the start answered. */
  readonly pane: string | null
  readonly remoteCwd: string | null
  readonly remoteTop: string | null
  /** Where the agent writes its sentinel on the host. */
  readonly sentinel: string | null
  readonly briefed: boolean
  /** When the host first stopped answering about this agent. */
  readonly unreachableSince: number | null
  readonly ended: boolean
  /** The run is done with this agent, but its pane has not been closed yet. */
  readonly stopPending: boolean
  /** The remote sentinel text last copied here, and text seen once that did not parse. */
  readonly landed: string | null
  readonly unparsed: string | null
}

export type HostSeen = {
  readonly at: number
  readonly reading: MemoryReading
  /** Why the last placement did not use this host; null when it did or could have. */
  readonly refusal: string | null
}

const TASK = /^[a-z][a-z0-9_-]{0,31}$/

const parse = <T>(text: string | null): T | null => {
  if (text === null) return null
  try { return JSON.parse(text) as T } catch { return null }
}

/** The placement records and last host readings under `<instance state>/hosts/`. */
export function hostStore(stateDirectory: string) {
  const folder = join(stateDirectory, 'hosts')
  const placements = join(folder, 'placements')
  const statusFile = join(folder, 'status.json')
  const left = join(folder, 'left')
  const leftFile = (record: Placed): string => join(left, `${record.task}.${String(record.startedAt)}.json`)
  const read = async (task: string): Promise<Placed | null> =>
    TASK.test(task) ? parse<Placed>(await readText(join(placements, `${task}.json`))) : null
  const status = async (): Promise<Record<string, HostSeen>> => parse<Record<string, HostSeen>>(await readText(statusFile)) ?? {}
  return {
    read,
    write: async (record: Placed): Promise<void> => {
      if (!TASK.test(record.task)) return
      await mkdir(placements, { recursive: true })
      await replaceFile(join(placements, `${record.task}.json`), `${JSON.stringify(record, null, 2)}\n`)
    },
    all: async (): Promise<Placed[]> => {
      const names = await readdir(placements).catch(() => [] as string[])
      const records = await Promise.all(names.filter((name) => name.endsWith('.json')).sort()
        .map((name) => read(name.slice(0, -'.json'.length))))
      return records.filter((record): record is Placed => record !== null)
    },
    status,
    /** Keep a pane still to be closed after its row has been placed again elsewhere. */
    shelve: async (record: Placed): Promise<void> => {
      await mkdir(left, { recursive: true })
      await replaceFile(leftFile(record), `${JSON.stringify(record, null, 2)}\n`)
    },
    shelved: async (): Promise<Placed[]> => {
      const names = await readdir(left).catch(() => [] as string[])
      const records = await Promise.all(names.filter((name) => name.endsWith('.json')).sort()
        .map(async (name) => parse<Placed>(await readText(join(left, name)))))
      return records.filter((record): record is Placed => record !== null)
    },
    drop: (record: Placed): Promise<void> => rm(leftFile(record), { force: true }),
    saw: async (host: string, seen: HostSeen): Promise<void> => {
      await mkdir(folder, { recursive: true })
      await replaceFile(statusFile, `${JSON.stringify({ ...await status(), [host]: seen }, null, 2)}\n`)
    },
  }
}

export type HostStore = ReturnType<typeof hostStore>
