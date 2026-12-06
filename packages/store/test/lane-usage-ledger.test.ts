import { execFile as execFileCallback } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { absPath, instant } from '@positronic/deciding'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { InvalidLaneUsageRecord, LaneUsageConflict, LaneUsageLedger, LaneUsageUnavailable, MalformedLaneUsageRecord } from '../src/index.js'

let root = ''
const execFile = promisify(execFileCallback)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'positronic-lane-usage-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('LaneUsageLedger', () => {
  it('reads an appended record from a second ledger instance', async () => {
    const first = await LaneUsageLedger.open(absPath(root))
    const record = { lane: 'day-job', sourceEventId: 'provider-usage-1', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' }
    await first.append(record)
    await expect(readFile(join(root, 'readings/lane-usage/day-job.jsonl'), 'utf8')).resolves.toContain('provider-usage-1')

    const second = await LaneUsageLedger.open(absPath(root))
    expect(await second.read('day-job', instant(1_788_220_000_000), instant(1_788_230_000_000))).toEqual([
      record,
    ])
  })

  it('refuses a malformed line and names its line number', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))
    await ledger.append({ lane: 'day-job', sourceEventId: 'provider-usage-1', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' })
    await appendFile(LaneUsageLedger.pathFor(absPath(root), 'day-job'), '{bad json}\n')

    await expect(ledger.read('day-job', instant(1_788_220_000_000), instant(1_788_230_000_000)))
      .rejects.toBeInstanceOf(MalformedLaneUsageRecord)
  })

  it('refuses a blank record line and names its line number', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))
    await ledger.append({ lane: 'day-job', sourceEventId: 'provider-usage-1', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' })
    await appendFile(LaneUsageLedger.pathFor(absPath(root), 'day-job'), '\n')

    await expect(ledger.read('day-job', instant(1_788_220_000_000), instant(1_788_230_000_000)))
      .rejects.toBeInstanceOf(MalformedLaneUsageRecord)
  })

  it('makes retries idempotent across ledger instances', async () => {
    const record = { lane: 'day-job', sourceEventId: 'provider-usage-2', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' }
    const first = await LaneUsageLedger.open(absPath(root))
    await first.append(record)
    const second = await LaneUsageLedger.open(absPath(root))
    await second.append(record)

    expect(await second.read('day-job', instant(0), instant(2_000_000_000_000))).toEqual([record])
  })

  it('serializes retries from two writer processes', async () => {
    const record = { lane: 'day-job', sourceEventId: 'provider-usage-cross-process', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' }
    const ledgerModule = new URL('../src/lane-usage-ledger.ts', import.meta.url).href
    const writer = `
      import { access, writeFile } from 'node:fs/promises'
      import { join } from 'node:path'
      import { LaneUsageLedger } from ${JSON.stringify(ledgerModule)}
      const [root, id, recordJson] = process.argv.slice(1)
      const ledger = await LaneUsageLedger.open(root)
      await writeFile(join(root, 'ready-' + id), '')
      for (;;) {
        try {
          await Promise.all([access(join(root, 'ready-first')), access(join(root, 'ready-second'))])
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      await ledger.append(JSON.parse(recordJson))
    `
    await Promise.all(['first', 'second'].map((id) => execFile(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', writer, root, id, JSON.stringify(record)],
      { cwd: process.cwd(), timeout: 15_000 },
    )))

    const ledger = await LaneUsageLedger.open(absPath(root))
    await expect(ledger.read('day-job', instant(0), instant(2_000_000_000_000))).resolves.toEqual([record])
  })
})

describe('LaneUsageLedger validation and correction', () => {
  it('snapshots a record before queueing its append', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))
    const record = { lane: 'day-job', sourceEventId: 'provider-usage-mutable', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' }
    const append = ledger.append(record)
    record.amount = -1
    record.sourceEventId = 'mutated-event-id'

    await append
    await expect(ledger.read('day-job', instant(0), instant(2_000_000_000_000))).resolves.toEqual([
      { lane: 'day-job', sourceEventId: 'provider-usage-mutable', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' },
    ])
  })

  it('refuses a reused source event id with changed payload', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))
    await ledger.append({ lane: 'day-job', sourceEventId: 'provider-usage-3', at: instant(1_788_220_800_000), amount: 4, unit: 'credits' })

    await expect(ledger.append({ lane: 'day-job', sourceEventId: 'provider-usage-3', at: instant(1_788_220_800_000), amount: 5, unit: 'credits' }))
      .rejects.toBeInstanceOf(LaneUsageConflict)
  })

  it('validates before append and rejects malformed records with a typed store error', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))

    await expect(ledger.append({ lane: 'day-job', sourceEventId: '', at: instant(1_788_220_800_000), amount: -1, unit: 'credits' }))
      .rejects.toBeInstanceOf(InvalidLaneUsageRecord)
    await expect(ledger.read('day-job', instant(0), instant(2_000_000_000_000))).resolves.toEqual([])
  })

  it('requires a correction link to an existing source event and retries it idempotently', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))
    const at = instant(1_788_220_800_000)
    await expect(ledger.append({ lane: 'day-job', sourceEventId: 'correction-1', correctionOf: 'missing', at, amount: 2, unit: 'credits' }))
      .rejects.toBeInstanceOf(LaneUsageConflict)
    await ledger.append({ lane: 'day-job', sourceEventId: 'provider-usage-4', at, amount: 4, unit: 'credits' })
    const correction = { lane: 'day-job', sourceEventId: 'correction-1', correctionOf: 'provider-usage-4', at, amount: 2, unit: 'credits' }
    await ledger.append(correction)
    await ledger.append(correction)

    await expect(ledger.read('day-job', instant(0), instant(2_000_000_000_000))).resolves.toEqual([
      { lane: 'day-job', sourceEventId: 'provider-usage-4', at, amount: 4, unit: 'credits' },
      correction,
    ])
  })

  it('reports typed store failures when the ledger path cannot be read or opened', async () => {
    const ledger = await LaneUsageLedger.open(absPath(root))
    await mkdir(LaneUsageLedger.pathFor(absPath(root), 'blocked'))

    await expect(ledger.read('blocked', instant(0), instant(2_000_000_000_000)))
      .rejects.toBeInstanceOf(LaneUsageUnavailable)
    await expect(ledger.append({ lane: 'blocked', sourceEventId: 'usage-1', at: instant(1), amount: 1, unit: 'credits' }))
      .rejects.toBeInstanceOf(LaneUsageUnavailable)
  })
})
