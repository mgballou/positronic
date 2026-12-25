/**
 * A usage limit is a wait, not a fault. The daemon's own replays of the two
 * outages are in `apps/daemon/test/usage-limit-live.test.ts`; these are the
 * rules under them.
 */

import { describe, expect, it } from 'vitest'

import { readPane } from '../src/adapters/pane-screen.js'
import { CLAUDE_CODE_MARKERS } from '../src/adapters/claude-code.js'
import { CODEX_MARKERS } from '../src/adapters/codex.js'
import { decide, laneEnded, poolLimitedUntil, poolLimitPassedAt } from '../src/decide.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import { poolWindowOf } from '../src/pool-reader.js'
import { costPerPoint, dollars, eventId, instant, mins, paneId, percent, spentShare, taskId, zone } from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import { limitResetOf } from '../src/window.js'

const EASTERN = zone('America/New_York')
const at = (time: string) => instant(Date.parse(time))
const NOW = at('2026-12-11T18:10:00-05:00')
const RESET = at('2026-12-11T20:40:00-05:00')

describe('the reset a limit line names', () => {
  it.each([
    ['8:39 PM', '2026-12-11T18:10:53-05:00', '2026-12-11T20:39:00-05:00'],
    ['9:01 AM', '2026-12-12T06:26:25-05:00', '2026-12-12T09:01:00-05:00'],
    ['Dec 12th, 2026 4:00 AM', '2026-12-12T00:08:00-05:00', '2026-12-12T04:00:00-05:00'],
    ['Oct 5th, 3:00 PM', '2026-10-03T12:00:00-04:00', '2026-10-05T15:00:00-04:00'],
    ['Jan 2 at 5am', '2026-12-31T12:00:00-05:00', '2027-01-02T05:00:00-05:00'],
    ['3am (America/New_York)', '2026-12-12T01:00:00-05:00', '2026-12-12T03:00:00-05:00'],
    ['3am (America/Chicago)', '2026-12-12T01:00:00-05:00', '2026-12-12T04:00:00-05:00'],
  ])('reads %s', (face, now, reset) => {
    expect(limitResetOf(face, at(now), EASTERN)).toBe(at(reset))
  })

  it.each([
    ['8:39 PM', '2026-12-11T20:39:30-05:00'],
    ['Dec 12th, 2026 4:00 AM', '2026-12-12T04:00:30-05:00'],
    ['soon', '2026-12-11T18:10:00-05:00'],
  ])('gives none for %s once it has passed or cannot be read', (face, now) => {
    expect(limitResetOf(face, at(now), EASTERN)).toBeNull()
  })
})

describe('what counts as a limit on the screen', () => {
  it('reads no limit from a pane that quotes the words', () => {
    expect(readPane('+  "You’ve hit your usage limit" is the line to match\n\n› Ask', CODEX_MARKERS)).toEqual({ kind: 'ready' })
    expect(readPane('● The pane said You\'ve hit your 5-hour limit\n\n>', CLAUDE_CODE_MARKERS)).toEqual({ kind: 'ready' })
  })

  it('leaves the pool open when one Claude model is out', () => {
    expect(readPane('● You\'ve hit your Opus limit · resets 3am\n\n>', CLAUDE_CODE_MARKERS)).toEqual({ kind: 'ready' })
  })
})

const SEED: RunSeed = {
  zone: EASTERN, rate: costPerPoint(0.39), ceiling: percent(95), deadline: null, concurrency: 4, idleSpan: mins(20),
  refill: false, recapWait: mins(10), taskKind: 'codex',
  taskAgents: { default: { kind: 'codex', pool: 'codex' }, byClass: { relay: { kind: 'pi', pool: 'gateway' } } },
  pools: { openai: { concurrency: 4 }, codex: { concurrency: 2, parent: 'openai' }, astra: { concurrency: 2, parent: 'openai' }, gateway: { concurrency: 2 } },
}
const row = (id: string, extra: Partial<Task> = {}): Task => ({
  id: taskId(id), budget: dollars(2), minutes: mins(30), lock: null, brief: 'work', ...extra,
})
const run = (over: Partial<RunState> = {}, seed: Partial<RunSeed> = {}): RunState => ({
  ...EMPTY_RUN_STATE({ ...SEED, ...seed }), phase: 'dispatching', startedAt: instant(NOW - mins(30)),
  limited: [{ task: taskId('gone'), until: RESET, owed: false, since: NOW, pool: 'codex' }], ...over,
})
const starts = (state: RunState, now = NOW) =>
  decide(state, now).commands.flatMap((command) => (command.kind === 'start-task' ? [String(command.task)] : []))

describe('a pool at its limit', () => {
  it('starts nothing before the reset, starts at it, and leaves other accounts alone', () => {
    const state = run({ queue: [row('codex-row'), row('relay-row', { class: 'relay' })] })
    expect(starts(state)).toEqual(['relay-row'])
    expect(starts(state, RESET)).toEqual(['codex-row', 'relay-row'])
    expect(poolLimitedUntil('astra', state, NOW)).toBe(RESET)
    expect(poolLimitedUntil('gateway', state, NOW)).toBeNull()
  })

  it('does not end a run whose only rows wait for the reset', () => {
    for (const phase of ['dispatching', 'settling', 'feed-queue'] as const) {
      expect(['dispatching', 'feed-queue']).toContain(decide(run({ phase, queue: [row('codex-row')] }), NOW).phase)
    }
  })

  it('is not the line that ends a lane', () => {
    expect(laneEnded(run({}, { endsWith: 'codex' }), NOW)).toBe(false)
  })

  it('does not read the silence of the hold as a stopped daemon', () => {
    const events = [NOW, instant(RESET - mins(1))].map((when, i) => ({
      kind: 'queue.rowRefused', row: 'x', why: 'pool-usage-limited', at: when, id: eventId(String(i + 1).padStart(12, '0')),
      origin: { kind: 'schedule' }, causedBy: null,
    }) as unknown as Event)
    expect(decide(run({ queue: [row('codex-row')], recent: events }), RESET).phase).toBe('dispatching')
    expect(decide(run({ queue: [row('codex-row')], recent: events, limited: [] }), RESET).phase).toBe('recovering')
  })
})

describe('the folds', () => {
  const fold = (state: RunState, event: object) =>
    reduce(state, { at: NOW, id: eventId('000000000001'), origin: { kind: 'schedule' }, causedBy: null, ...event } as Event)

  it('drops the limit an older daemon logged as a fault, and keeps a real one', () => {
    const real = { runner: 'pi', fault: 'pi-not-answering' }
    const state = fold(run(), { kind: 'runner.probed', faults: [{ runner: 'codex', fault: 'codex-usage-limit' }, real] })
    expect(state.runnerFaults).toEqual([real])
  })

  it('opens the whole pool when a held pane is seen working before its reset', () => {
    const limited = ['one', 'two'].map((id) => ({ task: taskId(id), until: RESET, owed: true, since: NOW, pool: 'codex' }))
    const state = fold(run({ limited }), { kind: 'task.limit_lifted', task: taskId('one'), pool: 'codex' })
    expect(poolLimitedUntil('codex', state, NOW)).toBeNull()
    expect(state.limited?.map((hold) => hold.owed)).toEqual([false, true])
  })

  it('puts a row whose pane is gone back in the queue with its signals cleared', () => {
    const task = row('one')
    const state = fold(run({
      queue: [task], started: [task.id], running: [{ task, pane: paneId('p'), since: NOW, pool: 'codex' }],
      signals: [{ task: task.id, signals: [{ kind: 'went-working', at: NOW }] }], nudged: [{ task: task.id, at: NOW }],
    }), { kind: 'task.limit_requeued', task: task.id, pane: paneId('p') })
    expect([state.running, state.started, state.signals, state.nudged]).toEqual([[], [], [], []])
    expect(starts(state, RESET)).toEqual(['one'])
  })
})

it('takes a reader at its word when it calls its own figure stale', () => {
  const print = { fiveHourPct: 100, weekPct: null, resetsAt: null }
  expect(poolWindowOf({ ...print, stale: 'two hours old' })?.stale).toBe(true)
  expect(poolWindowOf({ ...print, stale: null })).not.toHaveProperty('stale')
})

it('says when the latest hold on a pool’s account passed, and nothing while none has', () => {
  const state = run()
  expect(poolLimitPassedAt('codex', state, NOW)).toBeNull()
  expect(poolLimitPassedAt('codex', state, RESET)).toBe(RESET)
  expect(poolLimitPassedAt('gateway', state, RESET)).toBeNull()
  // One account stands behind a pool and its siblings.
  expect(poolLimitPassedAt('astra', state, RESET)).toBe(RESET)
  expect(poolLimitPassedAt('astra', run({ limited: [{ task: taskId('gone'), until: RESET, owed: false, pool: 'openai' }] }), RESET)).toBe(RESET)
})

it('drops the readings and moves the holds of the pools a new account plan replaces, and of no other', () => {
  const read = (state: RunState, event: object) =>
    reduce(state, { kind: 'codex.account_read', at: NOW, id: eventId('000000000001'), causedBy: null, ...event } as unknown as Event)
  const window = { shape: 'window' as const, percent: spentShare(100), readAt: NOW }
  const hold = { task: taskId('gone'), until: RESET, owed: false, since: NOW }
  const opens = instant(NOW + mins(5))
  const account = { readAt: NOW, planType: 'plus', windows: [], resetCredits: null }
  const state = run({
    poolReadings: { codex: window, other: window },
    limited: [{ ...hold, pool: 'codex' }, { ...hold, pool: 'other' }],
  })

  const replaced = read(state, { account, replaceLimits: { pools: ['codex'], until: opens } })
  expect(replaced.poolReadings).toEqual({ other: window })
  expect(replaced.limited?.map(({ pool, until }) => [pool, until])).toEqual([['codex', opens], ['other', RESET]])

  const same = read(state, { account })
  expect(same).toMatchObject({ codexAccount: account, poolReadings: state.poolReadings, limited: state.limited })
})
