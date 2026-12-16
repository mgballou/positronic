import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { EMPTY_RUN_STATE, costPerPoint, instant, mins, paneId, percent, zone } from '../../../packages/deciding/src/index.js'
import type { EventDraft, RunState } from '../../../packages/deciding/src/index.js'
import { NightSpend, dropNameOf, dropReader, meterChatShare, meterUsage, payloadReading, sessionCostOf, statusDropDir } from '../src/usage-meter.js'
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
    expect(payloadReading(payload(20, 10), paneId('w1:p1'), 'idle', NOW, UTC)).toEqual({
      kind: 'reading', percent: 20, resetFace: '11:00pm', resetAt: FIVE, weekPercent: 10, weekResetAt: WEEK,
      instrument: 'payload', readAt: NOW, source: 'w1:p1', paneState: 'idle',
    })
  })

  it('makes no reading of a payload with no five-hour block, or of text that is no payload', () => {
    expect(payloadReading(payload(null, 70), paneId('w1:p1'), 'working', NOW, UTC)).toBeNull()
    expect(payloadReading('not json', paneId('w1:p1'), 'working', NOW, UTC)).toBeNull()
  })

  it('makes no reading of a payload whose five-hour window has already reset', () => {
    expect(payloadReading(payload(20, 10), paneId('w1:p1'), 'working', instant(FIVE), UTC)).toBeNull()
  })

  it('keeps the five-hour figure and drops a weekly block whose reset has passed', () => {
    const expired = JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 20, resets_at: FIVE / 1000 },
        seven_day: { used_percentage: 70, resets_at: NOW / 1000 },
      },
    })
    expect(payloadReading(expired, paneId('w1:p1'), 'working', NOW, UTC)).toMatchObject({
      percent: 20, weekPercent: null, weekResetAt: null,
    })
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
    const lines = await run(STATE, new Map([['a', 'working'], ['b', 'idle']]), { a: payload(20, 10), b: payload(50, 80) })
    expect(lines.map((line) => line.kind)).toEqual(['window.read', 'week.read'])
    expect(lines[1]).toMatchObject({ percent: 10, from: 'a' })
  })

  it('writes nothing when no pane left a reading, or when the panes say what the run already holds', async () => {
    expect(await run(STATE, new Map([['a', 'working']]), {})).toEqual([])
    const first = await run(STATE, new Map([['a', 'working']]), { a: payload(20, 10) })
    const read = first[0]
    if (read?.kind !== 'window.read') throw new Error('no window.read')
    const held = { ...STATE, readings: read.readings, week: { percent: percent(10), from: paneId('a'), readAt: NOW, resetAt: instant(WEEK) } }
    expect(await run({ ...held }, new Map([['a', 'working']]), { a: payload(20, 10) })).toEqual([])
  })

  it('says a rejected figure once, not again every tick the panes repeat it', async () => {
    const held = { ...STATE, week: { percent: percent(60), from: paneId('a'), readAt: NOW, resetAt: instant(WEEK) } }
    const first = await run(held, new Map([['a', 'working']]), { a: payload(20, 10) })
    expect(first.map((line) => line.kind)).toEqual(['window.read', 'week.read_rejected'])
    const read = first[0]
    if (read?.kind !== 'window.read') throw new Error('no window.read')
    expect(await run({ ...held, readings: read.readings }, new Map([['a', 'working']]), { a: payload(20, 10) })).toEqual([])
  })

  it('replaces stale readings when no current pane has a valid reading', async () => {
    const previous = payloadReading(payload(20, 10), paneId('closed:pane'), 'working', NOW, UTC)
    if (previous === null) throw new Error('expected a previous reading')
    const state = { ...STATE, readings: [previous] }
    const lines = await run(state, new Map(), {})

    expect(lines).toEqual([{ at: NOW, kind: 'window.read', readings: [] }])
  })
})

describe('sessionCostOf', () => {
  it('reads the session and its cost.total_cost_usd', () => {
    expect(sessionCostOf(JSON.stringify({ session_id: 's1', cost: { total_cost_usd: 1.25 } }))).toEqual({ session: 's1', dollars: 1.25 })
  })

  it.each([
    ['not JSON', 'nope'],
    ['no session', JSON.stringify({ cost: { total_cost_usd: 1 } })],
    ['no cost', JSON.stringify({ session_id: 's1' })],
    ['a negative cost', JSON.stringify({ session_id: 's1', cost: { total_cost_usd: -1 } })],
    ['a cost in words', JSON.stringify({ session_id: 's1', cost: { total_cost_usd: '1' } })],
  ])('is no cost for %s', (_name, text) => {
    expect(sessionCostOf(text)).toBeNull()
  })
})

describe('NightSpend', () => {
  it('counts a task session whole and the chat from its first reading', () => {
    const spend = new NightSpend()
    spend.note({ session: 'chat', dollars: 10 }, { chat: true, whole: false })
    spend.note({ session: 'task', dollars: 3 }, { chat: false, whole: true })
    expect(spend.share()).toBe(0)
    spend.note({ session: 'chat', dollars: 11 }, { chat: true, whole: false })
    expect(spend.share()).toBe(0.25)
    expect(spend.taskSpent()).toBe(true)
  })

  it('has no share while nothing is spent, and no task spend from the chat alone', () => {
    const spend = new NightSpend()
    expect(spend.share()).toBeNull()
    spend.note({ session: 'chat', dollars: 1 }, { chat: true, whole: false })
    spend.note({ session: 'chat', dollars: 2 }, { chat: true, whole: false })
    expect(spend.taskSpent()).toBe(false)
  })

  it('never counts a session backward', () => {
    const spend = new NightSpend()
    spend.note({ session: 'task', dollars: 3 }, { chat: false, whole: true })
    spend.note({ session: 'chat', dollars: 1 }, { chat: true, whole: false })
    spend.note({ session: 'chat', dollars: 2 }, { chat: true, whole: false })
    spend.note({ session: 'chat', dollars: 0 }, { chat: true, whole: false })
    expect(spend.share()).toBe(0.25)
  })
})

describe('meterChatShare', () => {
  const cost = (session: string, dollars: number) => JSON.stringify({ session_id: session, cost: { total_cost_usd: dollars } })

  it('says once that the chat passed its share', async () => {
    const spend = new NightSpend()
    spend.note({ session: 'task', dollars: 1 }, { chat: false, whole: true })
    const appended: EventDraft[] = []
    const append = async (event: EventDraft) => { appended.push(event) }
    const input = { state: STATE, spend, others: [null], limit: 0.35, now: NOW, append }
    expect(await meterChatShare({ ...input, chat: cost('chat', 5) })).toBe(0)
    expect(await meterChatShare({ ...input, chat: cost('chat', 6) })).toBe(1)
    expect(appended).toEqual([expect.objectContaining({ kind: 'desk.share_passed', share: 0.5, limit: 0.35 })])
    const said = { ...input.state, deskShare: { share: 0.5, limit: 0.35, at: NOW } }
    expect(await meterChatShare({ ...input, state: said, chat: cost('chat', 9) })).toBe(0)
  })
})
