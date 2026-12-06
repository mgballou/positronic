import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, open as openFile, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { absPath } from '@positronic/deciding'
import type { AbsPath, LaneUsageRecord } from '@positronic/deciding'
import { InvalidLaneUsageRecord, LaneUsageConflict, LaneUsageUnavailable, MalformedLaneUsageRecord } from './errors.js'

const IGNORE = (): undefined => undefined
const IN_FLIGHT_BY_PATH = new Map<string, Promise<unknown>>()
const LOCK_WAIT_MS = 120_000
const LOCK_STALE_MS = 5_000
const SAME_PROCESS_START_MS = 5 * 60 * 1000

type LockOwner = { readonly pid: number; readonly started: number; readonly token: string }

/** One append-only JSONL file per lane under `<root>/readings/lane-usage/`. */
export class LaneUsageLedger {
  readonly #root: AbsPath

  private constructor(root: AbsPath) {
    this.#root = root
  }

  static async open(root: AbsPath): Promise<LaneUsageLedger> {
    const directory = join(root, 'readings', 'lane-usage')
    try {
      await mkdir(directory, { recursive: true })
    } catch (cause) {
      throw LaneUsageUnavailable.cannotOpen(directory, detailOf(cause), codeOf(cause))
    }
    return new LaneUsageLedger(root)
  }

  static pathFor(root: AbsPath, lane: string): AbsPath {
    return absPath(join(root, 'readings', 'lane-usage', `${encodeURIComponent(lane)}.jsonl`))
  }

  append(record: LaneUsageRecord): Promise<void> {
    const snapshot = { ...record }
    const validation = reasonFor(snapshot)
    if (validation !== undefined) return Promise.reject(InvalidLaneUsageRecord.at('lane usage', validation))
    const sourceEventId = snapshot.sourceEventId
    if (sourceEventId === undefined) return Promise.reject(InvalidLaneUsageRecord.at(String(LaneUsageLedger.pathFor(this.#root, snapshot.lane)), 'source event id is required'))
    const path = LaneUsageLedger.pathFor(this.#root, snapshot.lane)
    const previous = IN_FLIGHT_BY_PATH.get(path) ?? Promise.resolve()
    const next = previous.then(async () => {
      const release = await acquireLedgerLock(path)
      try {
        const all = await this.#readAll(snapshot.lane)
        const existing = all.find((item) => item.sourceEventId === sourceEventId)
        if (existing !== undefined) {
          if (sameRecord(existing, snapshot)) return
          throw LaneUsageConflict.sourceEvent(sourceEventId)
        }
        if (snapshot.correctionOf !== undefined) {
          const original = all.find((item) => item.sourceEventId === snapshot.correctionOf)
          if (original === undefined || original.correctionOf !== undefined || original.at !== snapshot.at || original.unit !== snapshot.unit) {
            throw LaneUsageConflict.correction(snapshot.correctionOf)
          }
        }
        await this.#appendOne(snapshot)
      } finally {
        await release()
      }
    })
    IN_FLIGHT_BY_PATH.set(path, next.then(IGNORE, IGNORE))
    return next
  }

  async read(lane: string, from: LaneUsageRecord['at'], to: LaneUsageRecord['at']): Promise<LaneUsageRecord[]> {
    return (await this.#readAll(lane)).filter((record) => record.at >= from && record.at < to)
  }

  async #readAll(lane: string): Promise<LaneUsageRecord[]> {
    const path = LaneUsageLedger.pathFor(this.#root, lane)
    let contents: string
    try {
      contents = await readFile(path, 'utf8')
    } catch (cause) {
      if (codeOf(cause) === 'ENOENT') return []
      throw LaneUsageUnavailable.cannotRead(path, detailOf(cause), codeOf(cause))
    }

    if (contents === '') return []
    const records: LaneUsageRecord[] = []
    const lines = contents.split('\n')
    for (const [index, line] of lines.entries()) {
      if (index === lines.length - 1 && line === '' && contents.endsWith('\n')) continue
      if (line.trim() === '') throw MalformedLaneUsageRecord.at(path, index + 1, 'record is empty')
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch (cause) {
        throw MalformedLaneUsageRecord.at(path, index + 1, detailOf(cause))
      }
      const validation = reasonFor(value)
      if (validation !== undefined || (value as LaneUsageRecord).lane !== lane) {
        throw MalformedLaneUsageRecord.at(path, index + 1, validation ?? 'record does not match the requested lane')
      }
      records.push(value as LaneUsageRecord)
    }
    const ids = new Map(records.map((record) => [record.sourceEventId, record]))
    for (const record of records) {
      if (record.correctionOf === undefined) continue
      const original = ids.get(record.correctionOf)
      if (original === undefined || original.correctionOf !== undefined || original.at !== record.at || original.unit !== record.unit) {
        throw LaneUsageConflict.correction(record.correctionOf)
      }
    }
    return records
  }

  async #appendOne(record: LaneUsageRecord): Promise<void> {
    const path = LaneUsageLedger.pathFor(this.#root, record.lane)
    const directory = dirname(path)
    try {
      await mkdir(directory, { recursive: true })
    } catch (cause) {
      throw LaneUsageUnavailable.cannotOpen(directory, detailOf(cause), codeOf(cause))
    }

    let handle: FileHandle
    try {
      handle = await openFile(path, 'a')
    } catch (cause) {
      throw LaneUsageUnavailable.cannotOpen(path, detailOf(cause), codeOf(cause))
    }
    try {
      await handle.write(`${JSON.stringify(record)}\n`, null, 'utf8')
      await handle.sync()
    } catch (cause) {
      throw LaneUsageUnavailable.cannotWrite(path, detailOf(cause), codeOf(cause))
    } finally {
      try {
        await handle.close()
      } catch (cause) {
        throw LaneUsageUnavailable.cannotWrite(path, detailOf(cause), codeOf(cause))
      }
    }
  }
}

async function acquireLedgerLock(path: string, level = 0): Promise<() => Promise<void>> {
  const lockPath = `${path}.lock`
  const owner: LockOwner = { pid: process.pid, started: ownStart(), token: randomUUID() }
  const deadline = Date.now() + LOCK_WAIT_MS

  while (Date.now() < deadline) {
    try {
      await mkdir(lockPath)
      try {
        await writeFile(join(lockPath, 'owner.json'), JSON.stringify(owner), { flag: 'wx' })
      } catch (cause) {
        if ((await readLockOwner(lockPath))?.token === owner.token) {
          await rm(lockPath, { recursive: true, force: true })
        }
        throw cause
      }
      return async () => releaseLedgerLock(lockPath, owner.token)
    } catch (cause) {
      if (codeOf(cause) !== 'EEXIST') {
        throw LaneUsageUnavailable.cannotOpen(lockPath, detailOf(cause), codeOf(cause))
      }
    }

    const observed = await readLockOwner(lockPath)
    const abandoned = observed === null
      ? await lockIsOlderThan(lockPath, LOCK_STALE_MS)
      : !(await lockOwnerIsAlive(observed))
    if (abandoned) {
      if (level >= 3) throw LaneUsageUnavailable.cannotOpen(lockPath, 'stale lock recovery exceeded its depth limit')
      const releaseTakeover = await acquireLedgerLock(`${lockPath}.takeover`, level + 1)
      try {
        const current = await readLockOwner(lockPath)
        const unchanged = observed === null
          ? current === null && await lockIsOlderThan(lockPath, LOCK_STALE_MS)
          : current?.token === observed.token && !(await lockOwnerIsAlive(current))
        if (unchanged) await rm(lockPath, { recursive: true, force: true })
      } finally {
        await releaseTakeover()
      }
      continue
    }
    await delay(10)
  }

  throw LaneUsageUnavailable.cannotOpen(lockPath, 'timed out waiting for another writer')
}

async function releaseLedgerLock(path: string, token: string): Promise<void> {
  const owner = await readLockOwner(path)
  if (owner?.token === token) await rm(path, { recursive: true, force: true })
}

async function readLockOwner(path: string): Promise<LockOwner | null> {
  try {
    const value: unknown = JSON.parse(await readFile(join(path, 'owner.json'), 'utf8'))
    if (typeof value !== 'object' || value === null) return null
    const owner = value as Partial<LockOwner>
    return Number.isInteger(owner.pid) && Number.isSafeInteger(owner.started) && typeof owner.token === 'string'
      ? owner as LockOwner
      : null
  } catch {
    return null
  }
}

async function lockIsOlderThan(path: string, age: number): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs > age
  } catch (cause) {
    return codeOf(cause) === 'ENOENT'
  }
}

async function lockOwnerIsAlive(owner: LockOwner): Promise<boolean> {
  try {
    process.kill(owner.pid, 0)
  } catch (cause) {
    if (codeOf(cause) !== 'EPERM') return false
  }
  const started = processStartedAt(owner.pid)
  return started === null || Math.abs(started - owner.started) <= SAME_PROCESS_START_MS
}

function ownStart(): number {
  return Math.round(Date.now() - process.uptime() * 1000)
}

function processStartedAt(pid: number): number | null {
  let elapsed: string
  try {
    elapsed = execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim()
  } catch {
    return null
  }
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(elapsed)
  if (match === null) return null
  const [, days, hours, minutes, seconds] = match
  const totalSeconds = Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds)
  return Date.now() - totalSeconds * 1000
}

function reasonFor(value: unknown): string | undefined {
  if (!(typeof value === 'object' && value !== null)) return 'record must be an object'
  const record = value as Record<string, unknown>
  if (
    typeof record.lane !== 'string' || record.lane.length === 0 ||
    typeof record.sourceEventId !== 'string' || record.sourceEventId.trim().length === 0 ||
    typeof record.at !== 'number' || !Number.isSafeInteger(record.at) ||
    typeof record.amount !== 'number' || !Number.isFinite(record.amount) || record.amount < 0 ||
    typeof record.unit !== 'string' || record.unit.length === 0 ||
    (record.correctionOf !== undefined && (typeof record.correctionOf !== 'string' || record.correctionOf.trim().length === 0 || record.correctionOf === record.sourceEventId))
  ) return 'record does not match the lane usage format'
  return undefined
}

function sameRecord(left: LaneUsageRecord, right: LaneUsageRecord): boolean {
  return left.lane === right.lane && left.sourceEventId === right.sourceEventId && left.correctionOf === right.correctionOf && left.at === right.at && left.amount === right.amount && left.unit === right.unit
}

function detailOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return typeof cause === 'string' ? cause : JSON.stringify(cause)
}

function codeOf(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined
  return typeof cause.code === 'string' ? cause.code : undefined
}
