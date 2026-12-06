import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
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

const RUN = runId('pos-depth')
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
  root = await mkdtemp(join(tmpdir(), 'positronic-store-depth-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const logPath = (): string => join(root, 'runs', RUN, 'log.jsonl')

describe('FileEventLog depth', () => {
  it('opens a missing log as empty and starts its first id at one', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)

    expect(log.appended).toBe(0)
    expect(await log.events()).toEqual([])
    expect(await log.replay(EMPTY_RUN_STATE(SEED))).toEqual(EMPTY_RUN_STATE(SEED))
    expect((await log.append(STARTED)).id).toBe('000000000001')

    await log.close()
  })

  it('continues ids in file order after closing and reopening', async () => {
    const first = await FileEventLog.open(absPath(root), RUN)
    const firstEvent = await first.append(STARTED)
    const secondEvent = await first.append(STARTED)
    await first.close()

    const reopened = await FileEventLog.open(absPath(root), RUN)
    expect(reopened.appended).toBe(2)
    const thirdEvent = await reopened.append(STARTED)

    expect((await reopened.events()).map(({ id }) => id)).toEqual([
      firstEvent.id,
      secondEvent.id,
      thirdEvent.id,
    ])
    expect(thirdEvent.id).toBe('000000000003')
    await reopened.close()
  })

  it('skips blank lines and valid JSON values without a string kind in events()', async () => {
    const log = await FileEventLog.open(absPath(root), RUN)
    const event = await log.append(STARTED)
    await log.close()
    await appendFile(logPath(), '\n{"other":"ignored"}\nnull\n{"kind":1}\n  \t\n')

    const reopened = await FileEventLog.open(absPath(root), RUN)
    expect(await reopened.events()).toEqual([event])
    await reopened.close()
  })

  it('drops a partial-only file and reuses the first id', async () => {
    const initial = await FileEventLog.open(absPath(root), RUN)
    await initial.close()
    await appendFile(logPath(), '{"kind":"run.started"')

    const recovered = await FileEventLog.open(absPath(root), RUN)
    expect(recovered.droppedTail).toBe(true)
    expect(recovered.appended).toBe(0)
    expect(await readFile(logPath(), 'utf8')).toBe('')
    expect((await recovered.append(STARTED)).id).toBe('000000000001')
    await recovered.close()
  })
})
