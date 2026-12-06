import { expect, it } from 'vitest'

import type { Event } from '../../../packages/deciding/src/index.js'
import { foldStartFailures } from '../src/start-failures.js'

let eventSequence = 0
const event = (kind: string, fields: Record<string, unknown> = {}): Event =>
  ({ id: `event-${++eventSequence}`, at: 1, kind, ...fields }) as Event

const starting = (task: string, attempt = 1): Event => event('task.starting', { task, attempt })
const failure = (task: string, attempt = 1, code = 'EIO'): Event => event('task.start_attempt_failed', {
  task, attempt, message: `${code}: failed`, code,
})
const settled = (task: string, attempts = 1): Event => event('task.start_failed', {
  task, attempts, message: 'failed to start',
})
const success = (task: string): Event => event('task.started', { task, pane: 'pane-1' })
const harnessFault = (): Event => event('fault.raised', {
  fault: { kind: 'harness-unreachable', detail: 'Task-start circuit breaker: harness unreachable' },
})
const probeClear = (): Event => event('fault.cleared', { why: 'Herdr answered the periodic start-failure probe' })
const publish = (recap: string, trigger: string): Event => event('recap.publishing', { recap, causedBy: trigger })
const recapFailed = (recap: string): Event => event('recap.failed', { recap, attempts: 3, message: 'write failed' })
const recapWriteFailed = (at: number): Event => event('daemon.fault_observed', {
  at, operation: 'recap publication', message: 'write failed', code: 'EIO',
})
const settledThree = (task: string): Event[] => [starting(task, 1), failure(task, 1), starting(task, 2), failure(task, 2),
  starting(task, 3), failure(task, 3), settled(task, 3)]

const cases: Array<{ name: string; events: Event[]; expected: unknown }> = [
    {
      name: 'a/c/e interleave with successful rows resetting the streak',
      events: [...settledThree('row-a'), starting('row-b'), success('row-b'), ...settledThree('row-c'),
        starting('row-d'), success('row-d'), ...settledThree('row-e')],
      expected: { abandonedStreak: 1, harnessFault: false, streakFault: false,
        rows: { 'row-a': { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'abandoned' },
          'row-b': { attempts: [], outcome: 'started' },
          'row-c': { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'abandoned' },
          'row-d': { attempts: [], outcome: 'started' },
          'row-e': { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'abandoned' } } },
    },
    {
      name: 'row-a failures at concurrency 5 remain per-row',
      events: [...settledThree('row-a'), ...['row-b', 'row-c', 'row-d', 'row-e'].flatMap((task) => [starting(task), success(task)])],
      expected: { abandonedStreak: 0, harnessFault: false, streakFault: false,
        rows: { 'row-a': { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }, { at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'abandoned' } } },
    },
    {
      name: 'Herdr refuses probes at +1/11/31/71 s',
      events: [harnessFault(), ...[1_000, 11_000, 31_000, 71_000].map((at) =>
        event('daemon.fault_observed', { at, operation: 'task start fault probe', message: 'Herdr refused', code: 'ECONNREFUSED' }))],
      expected: { abandonedStreak: 0, harnessFault: true, streakFault: false, probeFailures: 4,
        lastProbeAt: 71_000, rows: {} },
    },
    {
      name: 'Herdr comes back and resets row history and probe backoff',
      events: [starting('a'), failure('a'), harnessFault(),
        event('daemon.fault_observed', { at: 10_000, operation: 'task start fault probe', message: 'Herdr refused' }), probeClear()],
      expected: { abandonedStreak: 0, harnessFault: false, streakFault: false,
        probeFailures: 0, lastProbeAt: Number.NEGATIVE_INFINITY,
        rows: { a: { attempts: [], outcome: 'queued' } } },
    },
    {
      name: 'abandoned stays abandoned', events: [starting('a'), failure('a'), settled('a'), starting('a'), failure('a', 2)],
      expected: { abandonedStreak: 1, harnessFault: false, streakFault: false,
        rows: { a: { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'abandoned' } } },
    },
    {
      name: 'one refusal', events: [starting('a'), failure('a')],
      expected: { abandonedStreak: 0, harnessFault: false, streakFault: false,
        rows: { a: { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'queued' } } },
    },
    {
      name: 'escalation remains pinned through unrelated clear',
      events: [settled('a'), settled('b'), settled('c'), event('fault.cleared')],
      expected: { abandonedStreak: 3, harnessFault: false, streakFault: true,
        rows: { a: { attempts: [], outcome: 'abandoned' }, b: { attempts: [], outcome: 'abandoned' },
          c: { attempts: [], outcome: 'abandoned' } } },
    },
    {
      name: 'restart rebuilds counters from the log', events: [settled('a'), settled('b')],
      expected: { abandonedStreak: 2, harnessFault: false, streakFault: false,
        rows: { a: { attempts: [], outcome: 'abandoned' }, b: { attempts: [], outcome: 'abandoned' } } },
    },
    {
      name: 'fail, fail, then succeed on try 3', events: [starting('a', 1), failure('a', 1), starting('a', 2), failure('a', 2), starting('a', 3), success('a')],
      expected: { abandonedStreak: 0, harnessFault: false, streakFault: false,
        rows: { a: { attempts: [], outcome: 'started' } } },
    },
    {
      name: 'a Herdr probe cannot clear only the EIO streak fault',
      events: [settled('a'), settled('b'), settled('c'), starting('row-x'), failure('row-x'), probeClear()],
      expected: { abandonedStreak: 3, harnessFault: false, streakFault: true,
        rows: { a: { attempts: [], outcome: 'abandoned' }, b: { attempts: [], outcome: 'abandoned' },
          c: { attempts: [], outcome: 'abandoned' },
          'row-x': { attempts: [{ at: 1, message: 'EIO: failed', code: 'EIO' }], outcome: 'queued' } } },
    },
    {
      name: 'a successful start clears the streak fault',
      events: [settled('a'), settled('b'), settled('c'), starting('d'), success('d')],
      expected: { abandonedStreak: 0, harnessFault: false, streakFault: false,
        rows: { a: { attempts: [], outcome: 'abandoned' }, b: { attempts: [], outcome: 'abandoned' },
          c: { attempts: [], outcome: 'abandoned' }, d: { attempts: [], outcome: 'started' } } },
    },
    {
      name: 'later recap trigger of the same kind gets fresh tries after three failures',
      events: [publish('night', 'trigger-1'), publish('night', 'trigger-1'), publish('night', 'trigger-1'),
        recapFailed('night'), publish('night', 'trigger-2')],
      expected: { abandonedStreak: 0, harnessFault: false, streakFault: false, rows: {},
        recapAttempts: { 'trigger-1': 3, 'trigger-2': 1 }, recapTriggers: { night: 'trigger-2' } },
    },
    {
      name: 'recap failures and their retry time survive restart until publication succeeds',
      events: [publish('night', 'trigger-1'), recapWriteFailed(10_000), publish('night', 'trigger-2'),
        recapWriteFailed(20_000), event('recap.published', { recap: 'night' })],
      expected: { recapFailures: { night: 0 }, recapLastFailureAt: { night: Number.NEGATIVE_INFINITY } },
    },
]

it('folds dispatch failure history from the run log for retry, probe, restart, and recap cases', () => {
  for (const testCase of cases) {
    const folded = foldStartFailures(testCase.events)
    const { rows, ...state } = folded
    const rowsView = Object.fromEntries(Object.entries(rows).map(([task, row]) => [task, row]))
    const expected = testCase.expected as Record<string, unknown>
    expect({ ...state, rows: rowsView }, testCase.name).toMatchObject(expected)
    expect(foldStartFailures(testCase.events), `${testCase.name} after restart`).toEqual(folded)
  }
})
