import { describe, expect, it } from 'vitest'
import { EMPTY_RUN_STATE, reduce, replay } from '../src/event.js'
import type { Event, RunSeed } from '../src/event.js'
import {
  costPerPoint, eventId, instant, mins, percent, ruleId, taskId, zone,
} from '../src/primitives.js'

const SEED: RunSeed = {
  zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), recapWait: mins(10), refill: false,
}
const TASK = taskId('waiting-task')
const OTHER = taskId('other-task')
const base = (id: string, at = 1_000) => ({
  id: eventId(id), at: instant(at), origin: { kind: 'core' as const, rule: ruleId('dispatch') },
  causedBy: null,
})
const waited: Event = {
  ...base('waited'), kind: 'runner.waited', task: TASK, pool: 'first',
  chainIndex: 0, since: instant(1_000), waitedSeconds: 0,
}
const fell: Event = {
  ...base('fell', 61_000), kind: 'runner.fell', task: TASK, pool: 'first',
  chainIndex: 0, nextPool: 'second', waitedSeconds: 60,
}

describe('runner transitions projected from the log', () => {
  it('records a skipped runner without a pool as history without changing statistics', () => {
    const skipped: Event = {
      ...base('skipped'), kind: 'runner.skipped', task: TASK, runner: 'unavailable',
      fault: 'codex-network-unreachable', next: 'available',
    }
    const seed = EMPTY_RUN_STATE(SEED)
    const state = reduce(seed, skipped)
    expect(state.poolStats).toEqual(seed.poolStats)
    expect(state.runnerWaits).toEqual([])
    expect(state.started).toEqual([])
    expect(state.recent).toContainEqual(skipped)
  })

  it('counts skips for the named pool without charging saturation or waiting', () => {
    const skipped: Event = {
      ...base('skipped'), kind: 'runner.skipped', task: TASK, runner: 'unavailable',
      fault: 'codex-network-unreachable', next: 'available', pool: 'first', chainIndex: 0,
    }
    const state = replay([skipped, { ...skipped, id: eventId('skipped-again') }], EMPTY_RUN_STATE(SEED))
    expect(state.poolStats).toEqual([
      { pool: 'first', starts: [], waitedSeconds: 0, saturationFalls: 0, faultFalls: 2 },
    ])
  })

  it('keeps the first wait time and accounts only new seconds across chain links', () => {
    const other: Event = { ...waited, id: eventId('other-wait'), task: OTHER }
    const firstFall = replay([waited, other, fell], EMPTY_RUN_STATE(SEED))
    expect(firstFall.runnerWaits).toEqual([
      { task: TASK, pool: 'second', chainIndex: 1, since: instant(1_000), accountedSeconds: 60 },
      { task: OTHER, pool: 'first', chainIndex: 0, since: instant(1_000), accountedSeconds: 0 },
    ])
    const again: Event = {
      ...waited, id: eventId('waited-again'), at: instant(70_000), pool: 'second',
      chainIndex: 1, since: instant(70_000), waitedSeconds: 69,
    }
    const nextFall: Event = {
      ...fell, id: eventId('second-fall'), pool: 'second', chainIndex: 1,
      nextPool: 'third', waitedSeconds: 90,
    }
    const state = replay([again, nextFall], firstFall)
    expect(state.runnerWaits.find((wait) => wait.task === TASK)).toEqual({
      task: TASK, pool: 'third', chainIndex: 2, since: instant(1_000), accountedSeconds: 90,
    })
    expect(state.runnerWaits.find((wait) => wait.task === OTHER)).toEqual(firstFall.runnerWaits[1])
    expect(state.poolStats).toEqual([
      { pool: 'first', starts: [], waitedSeconds: 60, saturationFalls: 1, faultFalls: 0 },
      { pool: 'second', starts: [], waitedSeconds: 30, saturationFalls: 1, faultFalls: 0 },
    ])
  })

  it('records a fall with no prior wait without inventing a waiting task', () => {
    const state = reduce(EMPTY_RUN_STATE(SEED), fell)
    expect(state.runnerWaits).toEqual([])
    expect(state.poolStats).toEqual([
      { pool: 'first', starts: [], waitedSeconds: 60, saturationFalls: 1, faultFalls: 0 },
    ])
  })

  it('never subtracts accumulated pool waiting when a later fall reports less time', () => {
    const state = replay([
      waited, fell, { ...fell, id: eventId('shorter-fall'), waitedSeconds: 40 },
    ], EMPTY_RUN_STATE(SEED))
    expect(state.poolStats).toEqual([
      { pool: 'first', starts: [], waitedSeconds: 60, saturationFalls: 2, faultFalls: 0 },
    ])
  })

  it('replaces the runner fault snapshot when a new probe reports recovery', () => {
    const probed: Event = {
      ...base('probe'), kind: 'runner.probed',
      faults: [{ runner: 'first', fault: 'codex-network-unreachable' }],
    }
    const faulted = reduce(EMPTY_RUN_STATE(SEED), probed)
    expect(faulted.runnerFaults).toEqual([{ runner: 'first', fault: 'codex-network-unreachable' }])
    const recovered = reduce(faulted, { ...probed, id: eventId('recovered'), faults: [] })
    expect(recovered.runnerFaults).toEqual([])
  })
})
