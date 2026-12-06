import { describe, expect, it } from 'vitest'

import type { Event } from '../src/event.js'
import { EMPTY_RUN_STATE, reduce, replay } from '../src/event.js'
import {
  costPerPoint,
  eventId,
  instant,
  lockId,
  mins,
  percent,
  ruleId,
  runId,
  sourceId,
  taskId,
  zone,
} from '../src/primitives.js'

const AT = instant(1_787_461_650_000)
const SEED = EMPTY_RUN_STATE({
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 2,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
})

const TASK = taskId('runner-task')
const OTHER = taskId('other-runner-task')
const GPU = lockId('gpu')

const caused = (id: string) => ({
  id: eventId(id),
  at: AT,
  origin: { kind: 'core' as const, rule: ruleId('test') },
  causedBy: null,
})

const plain = (id: string) => ({ id: eventId(id), at: AT })

describe('runner folds', () => {
  it('counts a skipped pool fault only when the event names a pool', () => {
    const withoutPool: Event = {
      ...caused('skip-without-pool'),
      kind: 'runner.skipped',
      task: TASK,
      runner: 'claude',
      fault: 'model-unavailable',
      next: 'codex',
    }
    const withPool: Event = {
      ...caused('skip-with-pool'),
      kind: 'runner.skipped',
      task: TASK,
      runner: 'claude',
      fault: 'model-unavailable',
      next: 'codex',
      pool: 'claude-opus',
    }

    expect(reduce(SEED, withoutPool).poolStats).toEqual([])
    expect(reduce(SEED, withPool).poolStats).toEqual([
      { pool: 'claude-opus', starts: [], waitedSeconds: 0, saturationFalls: 0, faultFalls: 1 },
    ])
  })
})

describe('runner wait folds', () => {
  it('keeps a wait on fall, preserves other waits, and does not subtract time twice', () => {
    const waited: Event = {
      ...caused('wait'),
      kind: 'runner.waited',
      task: TASK,
      pool: 'claude-opus',
      chainIndex: 0,
      since: AT,
      waitedSeconds: 0,
    }
    const otherWait: Event = {
      ...caused('other-wait'),
      kind: 'runner.waited',
      task: OTHER,
      pool: 'codex',
      chainIndex: 1,
      since: AT,
      waitedSeconds: 0,
    }
    const fell: Event = {
      ...caused('fall'),
      kind: 'runner.fell',
      task: TASK,
      pool: 'claude-opus',
      chainIndex: 0,
      nextPool: 'codex',
      waitedSeconds: 40,
    }
    const fellAgain: Event = {
      ...caused('fall-again'),
      kind: 'runner.fell',
      task: TASK,
      pool: 'claude-opus',
      chainIndex: 1,
      nextPool: 'codex',
      waitedSeconds: 25,
    }
    const state = replay([waited, otherWait, fell, fellAgain], SEED)

    expect(state.runnerWaits).toEqual([
      { task: TASK, pool: 'codex', chainIndex: 2, since: AT, accountedSeconds: 25 },
      { task: OTHER, pool: 'codex', chainIndex: 1, since: AT, accountedSeconds: 0 },
    ])
    expect(state.poolStats).toEqual([
      { pool: 'claude-opus', starts: [], waitedSeconds: 40, saturationFalls: 2, faultFalls: 0 },
    ])
  })
})

describe('runner fall folds', () => {
  it('counts a fall for a task that was not waiting without inventing a wait', () => {
    const fell: Event = {
      ...caused('unwaited-fall'),
      kind: 'runner.fell',
      task: OTHER,
      pool: 'codex',
      chainIndex: 0,
      nextPool: 'codex-fast',
      waitedSeconds: 12,
    }

    const state = reduce(SEED, fell)

    expect(state.runnerWaits).toEqual([])
    expect(state.poolStats).toEqual([
      { pool: 'codex', starts: [], waitedSeconds: 12, saturationFalls: 1, faultFalls: 0 },
    ])
  })

  it('replaces the runner fault snapshot', () => {
    const probed: Event = {
      ...caused('probe'),
      kind: 'runner.probed',
      faults: [{ runner: 'claude', fault: 'model-unavailable' }],
    }

    const state = reduce({ ...SEED, runnerFaults: [{ runner: 'pi', fault: 'pi-not-answering' }] }, probed)

    expect(state.runnerFaults).toEqual([
      { runner: 'claude', fault: 'model-unavailable' },
    ])
  })
})

describe('world folds', () => {
  it('records each source signal but keeps an existing file path once', () => {
    const emitted = (id: string): Event => ({
      ...plain(id),
      kind: 'source.emitted',
      event: {
        source: sourceId('path'),
        at: AT,
        kind: 'file-appeared',
        payload: { path: 'assets/metadata.json' },
      },
    })

    const state = replay([emitted('appeared'), emitted('still-present')], SEED)

    expect(state.world.paths).toEqual(['assets/metadata.json'])
    expect(state.world.signals).toHaveLength(2)
  })

  it('does not release a lock held by another run', () => {
    const lock: Event = {
      ...plain('elsewhere'),
      kind: 'lock.elsewhere',
      holds: [{ lock: GPU, task: TASK, run: runId('other-run') }],
    }
    const release: Event = {
      ...caused('release'),
      kind: 'lock.released',
      lock: GPU,
      task: TASK,
    }

    expect(replay([lock, release], SEED).locks).toEqual([
      { lock: GPU, by: TASK, run: runId('other-run') },
    ])
  })
})
