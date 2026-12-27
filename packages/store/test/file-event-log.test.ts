import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  MalformedLogLine,
  absPath,
  costPerPoint,
  duration,
  EMPTY_RUN_STATE,
  instant,
  percent,
  runId,
  zone,
} from '@positronic/deciding'
import type { EventDraft, RunSeed } from '@positronic/deciding'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FileEventLog } from '../src/file-event-log.js'
import { LogClosed, LogUnavailable } from '../src/errors.js'

const RUN = runId('run-013')
const SEED: RunSeed = {
  zone: zone('UTC'),
  recapWait: duration(1_000),
  rate: costPerPoint(1),
  ceiling: percent(100),
  deadline: null,
  concurrency: 1,
  idleSpan: duration(1_000),
  refill: false,
}
const STARTED: EventDraft = {
  kind: 'run.started',
  at: instant(1_787_460_000_000),
  origin: { kind: 'schedule' },
  causedBy: null,
}

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'positronic-store-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const logPath = (): string => join(root, 'runs', RUN, 'log.jsonl')

describe('FileEventLog', () => {
  it('writes the event before append resolves and stamps its ordinal', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    const event = await log.append(STARTED)

    expect(event.id).toBe('000000000001')
    expect(await readFile(logPath(), 'utf8')).toBe(`${JSON.stringify(event)}\n`)
    await log.close()
  })

  it('serializes overlapping appends in order', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    const events = await Promise.all([log.append(STARTED), log.append(STARTED), log.append(STARTED)])

    expect(events.map((event) => event.id)).toEqual([
      '000000000001',
      '000000000002',
      '000000000003',
    ])
    await log.close()
  })

  it('replays the committed lines after reopening', async () => {
    const first = await FileEventLog.open(absPath(root), RUN)
    await first.append(STARTED)
    const before = await first.replay(EMPTY_RUN_STATE(SEED))
    await first.close()

    const reopened = await FileEventLog.open(absPath(root), RUN)
    expect(await reopened.replay(EMPTY_RUN_STATE(SEED))).toEqual(before)
    await reopened.close()
  })

  it('truncates a torn last line and records that recovery happened', async () => {
    const first = await FileEventLog.open(absPath(root), RUN)
    await first.append(STARTED)
    await first.close()
    await appendFile(logPath(), '{"kind":"run.started"')

    const recovered = await FileEventLog.open(absPath(root), RUN)
    const replayed = await recovered.replay(EMPTY_RUN_STATE(SEED))

    expect(recovered.droppedTail).toBe(true)
    expect(replayed.droppedTail).toBe(true)
    expect((await readFile(logPath(), 'utf8')).endsWith('\n')).toBe(true)
    await recovered.close()
  })

  it('rejects corruption before a later committed line', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    await log.append(STARTED)
    await log.close()
    const committedLine = await readFile(logPath(), 'utf8')
    await appendFile(logPath(), `not-json\n${committedLine}`)

    const reopened = await FileEventLog.open(absPath(root), RUN)

    await expect(reopened.replay(EMPTY_RUN_STATE(SEED))).rejects.toBeInstanceOf(MalformedLogLine)
    await reopened.close()
  })

  it('appends after a torn tail using the next committed id', async () => {
    const first = await FileEventLog.open(absPath(root), RUN)
    await first.append(STARTED)
    await first.close()
    await appendFile(logPath(), '{"kind":"run.started"')

    const recovered = await FileEventLog.open(absPath(root), RUN)
    const next = await recovered.append(STARTED)

    expect(next.id).toBe('000000000002')
    expect((await readFile(logPath(), 'utf8')).trim().split('\n')).toHaveLength(2)
    await recovered.close()
  })

  it('refuses to open a log path that is a directory', async () => {
    await mkdir(dirname(logPath()), { recursive: true })
    await mkdir(logPath())

    await expect(FileEventLog.open(absPath(root), RUN)).rejects.toBeInstanceOf(LogUnavailable)
  })

  it('rejects appends after close', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    await log.close()
    await log.close()

    await expect(log.append(STARTED)).rejects.toBeInstanceOf(LogClosed)
  })
})

describe('FileEventLog whose file is no longer at its path', () => {
  it('refuses an append once another file has taken the log path', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    const first = await log.append(STARTED)
    await rename(logPath(), `${logPath()}.moved`)
    await writeFile(logPath(), `${JSON.stringify(first)}\n`)

    await expect(log.append(STARTED)).rejects.toBeInstanceOf(LogUnavailable)
    expect(await log.events()).toEqual([first])
    expect(log.appended).toBe(1)
    await log.close()
  })

  it('refuses an append once the log file is removed', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    await log.append(STARTED)
    await rm(logPath())

    await expect(log.append(STARTED)).rejects.toMatchObject({ name: 'LogUnavailable', code: 'ENOENT' })
    expect(await log.events()).toEqual([])
    await log.close()
  })
})

it('skips and reports malformed committed lines while reading events', async () => {
  const log = await FileEventLog.open(absPath(root), RUN)
  await log.append(STARTED)
  await appendFile(logPath(), '{malformed sibling event}\n')
  await log.append({ ...STARTED, at: instant(1_787_460_000_001) })
  const malformed: number[] = []
  expect(await log.events((line) => malformed.push(line))).toHaveLength(2)
  const replayedMalformed: number[] = []
  await log.replaySkippingMalformed(EMPTY_RUN_STATE(SEED), (line) => replayedMalformed.push(line))
  expect(malformed).toEqual([2])
  expect(replayedMalformed).toEqual([2])
  await log.close()
})

it('inspects committed events without opening or repairing a log', async () => {
  const absolute = absPath(root)
  expect(await FileEventLog.readEvents(absolute, RUN)).toEqual([])
  await expect(readFile(logPath(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

  const log = await FileEventLog.open(absolute, RUN)
  const event = await log.append(STARTED)
  await log.close()
  const raw = `${JSON.stringify(event)}\n${JSON.stringify(event)}`
  await appendFile(logPath(), JSON.stringify(event))

  expect(await FileEventLog.readEvents(absolute, RUN)).toEqual([event])
  expect(await readFile(logPath(), 'utf8')).toBe(raw)
})

it('skips and reports unknown event kinds while replaying known committed lines', async () => {
  const log = await FileEventLog.open(absPath(root), RUN)
  await log.append(STARTED)
  await appendFile(logPath(), `${JSON.stringify({ kind: 'task.newer_build_event', at: 1 })}\n`)
  await log.append({ ...STARTED, at: instant(1_787_460_000_001) })
  const unknown: Array<{ line: number; kind: string }> = []
  const state = await log.replaySkippingMalformed(EMPTY_RUN_STATE(SEED), () => undefined, (line, kind) => unknown.push({ line, kind }))

  expect(state.startedAt).toBe(instant(1_787_460_000_001))
  expect(unknown).toEqual([{ line: 2, kind: 'task.newer_build_event' }])
  await log.close()
})
