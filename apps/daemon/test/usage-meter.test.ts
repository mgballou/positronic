import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { EMPTY_RUN_STATE, costPerPoint, instant, mins, paneId, percent, zone } from '../../../packages/deciding/src/index.js'
import type { EventDraft, RunState } from '../../../packages/deciding/src/index.js'
import { dropNameOf, dropReader, meterUsage, payloadReading, statusDropDir } from '../src/usage-meter.js'
import type { PaneState } from '../src/usage-meter.js'

const NOW = instant(Date.UTC(2026, 8, 4, 20, 0))
const UTC = zone('UTC')
const FIVE = Date.UTC(2026, 8, 4, 23, 0)
const WEEK = Date.UTC(2026, 8, 8, 9, 0)

const payload = (five: number | null, week: number) => JSON.stringify({
  rate_limits: {
    ...(five === null ? {} : { five_hour: { used_percentage: five, resets_at: FIVE / 1000 } }),
    seven_day: { used_percentage: week, resets_at: WEEK / 1000 },
  },
})

const STATE: RunState = EMPTY_RUN_STATE({
  zone: UTC, rate: costPerPoint(0.5), ceiling: percent(85), deadline: null, concurrency: 2,
  idleSpan: mins(20), refill: false, recapWait: mins(10),
})

describe('payloadReading', () => {
  it('reads both windows off a status-line payload and keeps the pane state it is given', () => {
    expect(payloadReading(payload(13, 6), paneId('w1:p1'), 'idle', NOW, UTC)).toEqual({
      kind: 'reading', percent: 13, resetFace: '11:00pm', resetAt: FIVE, weekPercent: 6, weekResetAt: WEEK,
      instrument: 'payload', readAt: NOW, source: 'w1:p1', paneState: 'idle',
    })
  })

  it('makes no reading of a payload with no five-hour block, or of text that is no payload', () => {
    expect(payloadReading(payload(null, 46), paneId('w1:p1'), 'working', NOW, UTC)).toBeNull()
    expect(payloadReading('not json', paneId('w1:p1'), 'working', NOW, UTC)).toBeNull()
  })

  it('makes no reading of a payload whose five-hour window has already reset', () => {
    expect(payloadReading(payload(13, 6), paneId('w1:p1'), 'working', instant(FIVE), UTC)).toBeNull()
  })
})

describe('the status drop', () => {
  let dir = ''
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'positronic-usage-meter-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('is CLAUDE_STATUSLINE_DIR when set, and the home statusline folder when not', () => {
    expect(statusDropDir({ CLAUDE_STATUSLINE_DIR: '/drops' }, '/home/x')).toBe('/drops')
    expect(statusDropDir({ CLAUDE_STATUSLINE_DIR: ' ' }, '/home/x')).toBe(join('/home/x', '.claude', 'statusline'))
  })

  it('names a pane file as the status line does, and names no other shape of id', () => {
    expect(dropNameOf(paneId('w4R:p1'))).toBe('w4R-p1.json')
    for (const id of ['w4R', 'a:b:c', '../x:p1', 'w-1:p1', ':p1']) expect([id, dropNameOf(paneId(id))]).toEqual([id, null])
  })

  it('reads a pane file in the drop and nothing outside it', async () => {
    await mkdir(join(dir, 'drop'))
    await writeFile(join(dir, 'drop', 'w1-p1.json'), 'inside')
    await writeFile(join(dir, 'outside.json'), 'outside')
    const read = dropReader(join(dir, 'drop'))
    expect(await read(paneId('w1:p1'))).toBe('inside')
    expect(await read(paneId('../outside'))).toBeNull()
    expect(await read(paneId('w9:p9'))).toBeNull()
  })
})

describe('meterUsage', () => {
  const run = async (state: RunState, panes: ReadonlyMap<string, PaneState>, drops: Record<string, string>) => {
    const lines: EventDraft[] = []
    await meterUsage({
      state, panes: new Map([...panes].map(([pane, s]) => [paneId(pane), s])),
      readDrop: async (pane) => drops[String(pane)] ?? null, now: NOW,
      append: async (event) => { lines.push(event) }, resetMovedSaid: new Set(),
    })
    return lines
  }

  it('writes the readings and the week the working panes give', async () => {
    const lines = await run(STATE, new Map([['a', 'working'], ['b', 'idle']]), { a: payload(13, 6), b: payload(40, 48) })
    expect(lines.map((line) => line.kind)).toEqual(['window.read', 'week.read'])
    expect(lines[1]).toMatchObject({ percent: 6, from: 'a' })
  })

  it('writes nothing when no pane left a reading, or when the panes say what the run already holds', async () => {
    expect(await run(STATE, new Map([['a', 'working']]), {})).toEqual([])
    const first = await run(STATE, new Map([['a', 'working']]), { a: payload(13, 6) })
    const read = first[0]
    if (read?.kind !== 'window.read') throw new Error('no window.read')
    const held = { ...STATE, readings: read.readings, week: { percent: percent(6), from: paneId('a'), readAt: NOW, resetAt: instant(WEEK) } }
    expect(await run({ ...held }, new Map([['a', 'working']]), { a: payload(13, 6) })).toEqual([])
  })
})
