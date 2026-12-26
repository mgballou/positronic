import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { Spend } from '../src/calibrate.js'
import { MalformedLogLine } from '../src/errors.js'
import type { Event, Phase, RunSeed } from '../src/event.js'
import {
  EMPTY_RUN_STATE,
  PHASES,
  RECENT_LIMIT,
  calibrate,
  isEventKind,
  queueView,
  reduce,
  replay,
  replayLines,
  replayReadableLines,
} from '../src/event.js'
import type { Fault } from '../src/fault.js'
import {
  costPerPoint,
  dollars,
  eventId,
  instant,
  laneId,
  lockId,
  mins,
  paneId,
  percent,
  ruleId,
  runId,
  sourceId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { EventId, Instant } from '../src/primitives.js'
import type { Origin, Task } from '../src/queue.js'

const T0 = instant(1_787_461_650_000)
const T1 = instant(1_787_461_651_000)
const T2 = instant(1_787_461_652_000)

const ORIGIN: Origin = { kind: 'core', rule: ruleId('test') }

const SEED_FIELDS: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const SEED = EMPTY_RUN_STATE(SEED_FIELDS)

const GAUNTLET = taskId('threejs-gauntlet-vs-the-pipeline')
const STYLE = taskId('style-transfer-feminine-presentation')

const GPU = lockId('gpu')

const gauntlet: Task = {
  id: GAUNTLET,
  budget: dollars(40),
  minutes: mins(240),
  lock: GPU,
  brief: 'queue/briefs/x.md',
}
const style: Task = {
  id: STYLE,
  budget: dollars(14),
  minutes: mins(120),
  lock: GPU,
  brief: 'queue/briefs/x.md',
}

const eid = (s: string): EventId => eventId(s)

const caused = (s: string, at: Instant) => ({
  id: eid(s),
  at,
  origin: ORIGIN,
  causedBy: null,
})

const plain = (s: string, at: Instant) => ({ id: eid(s), at })

const LOADED: Event = { ...caused('load', T0), kind: 'queue.loaded', tasks: [gauntlet, style] }

const startedGauntlet: Event = {
  ...caused('start', T1),
  kind: 'task.started',
  task: GAUNTLET,
  pane: paneId('wG:p1'),
}

const lockTaken: Event = {
  ...caused('lock', T1),
  kind: 'lock.taken',
  lock: GPU,
  task: GAUNTLET,
}

const sentinelSeen: Event = {
  ...plain('sent', T2),
  kind: 'sentinel.seen',
  task: GAUNTLET,
  seenAt: T2,
  outcome: 'the gauntlet landed',
  next: null,
}

describe('an empty run state', () => {
  it('starts idle', () => {
    expect(EMPTY_RUN_STATE(SEED_FIELDS).phase).toBe('idle')
  })

  it('has claimed no run', () => {
    expect(EMPTY_RUN_STATE(SEED_FIELDS).runId).toBeNull()
  })

  it('carries the seeded rate', () => {
    expect(EMPTY_RUN_STATE(SEED_FIELDS).rate).toBe(0.39)
  })

  it('knows no tasks', () => {
    expect(EMPTY_RUN_STATE(SEED_FIELDS).queue).toEqual([])
  })

  it('has dropped no tail', () => {
    expect(EMPTY_RUN_STATE(SEED_FIELDS).droppedTail).toBe(false)
  })

  it('holds no fault', () => {
    expect(EMPTY_RUN_STATE(SEED_FIELDS).fault).toBeNull()
  })
})

describe('every transition is caused by an event in the log', () => {
  it('moves phase on phase.entered', () => {
    const e: Event = {
      ...caused('p', T0),
      kind: 'phase.entered',
      phase: 'dispatching',
      from: 'idle',
    }
    expect(reduce(SEED, e).phase).toBe('dispatching')
  })

  it('leaves phase alone on a claim', () => {
    const e: Event = {
      ...caused('c', T0),
      kind: 'run.claimed',
      runId: runId('2026-08-23-midnight'),
      lane: laneId('midnight'),
      title: 'midnight',
    }
    expect(reduce(SEED, e).phase).toBe('idle')
  })

  it('leaves phase alone on a start', () => {
    expect(reduce(replay([LOADED], SEED), startedGauntlet).phase).toBe('idle')
  })

  it('records the claimed run id', () => {
    const e: Event = {
      ...caused('c', T0),
      kind: 'run.claimed',
      runId: runId('2026-08-23-midnight'),
      lane: laneId('midnight'),
      title: 'midnight',
    }
    expect(reduce(SEED, e).runId).toBe('2026-08-23-midnight')
  })

  it('records the claimed lane', () => {
    const e: Event = {
      ...caused('c', T0),
      kind: 'run.claimed',
      runId: runId('2026-08-23-midnight'),
      lane: laneId('midnight'),
      title: 'midnight',
    }
    expect(reduce(SEED, e).lane).toBe('midnight')
  })

  it('records a hold', () => {
    const e: Event = {
      ...caused('h', T0),
      kind: 'run.held',
      until: T2,
      why: 'window-full',
    }
    expect(reduce(SEED, e).holdUntil).toBe(T2)
  })

  it('drops the hold on leaving holding', () => {
    const held: Event = { ...caused('h', T0), kind: 'run.held', until: T2, why: 'window-full' }
    const moved: Event = {
      ...caused('p', T1),
      kind: 'phase.entered',
      phase: 'dispatching',
      from: 'holding',
    }
    expect(replay([held, moved], SEED).holdUntil).toBeNull()
  })

  it('keeps the hold while holding', () => {
    const held: Event = { ...caused('h', T0), kind: 'run.held', until: T2, why: 'window-full' }
    const moved: Event = {
      ...caused('p', T1),
      kind: 'phase.entered',
      phase: 'holding',
      from: 'dispatching',
    }
    expect(replay([held, moved], SEED).holdUntil).toBe(T2)
  })
})

describe('the queue is a projection of the log', () => {
  it('loads the tasks', () => {
    expect(reduce(SEED, LOADED).queue).toHaveLength(2)
  })

  it('appends an added task', () => {
    const added = taskId('a-late-arrival')
    const e: Event = {
      ...caused('add', T1),
      kind: 'queue.edited',
      edit: {
        kind: 'add',
        task: {
          id: added,
          budget: dollars(3),
          minutes: mins(10),
          lock: null,
          brief: 'queue/briefs/x.md',
        },
        origin: ORIGIN,
      },
      outcome: { kind: 'applied' },
    }
    expect(replay([LOADED, e], SEED).queue.map((t) => t.id)).toContain(added)
  })

  it('drops a pending task', () => {
    const e: Event = {
      ...caused('drop', T1),
      kind: 'queue.edited',
      edit: { kind: 'drop', task: STYLE, why: 'he said so', origin: ORIGIN },
      outcome: { kind: 'applied' },
    }
    expect(replay([LOADED, e], SEED).queue.map((t) => t.id)).not.toContain(STYLE)
  })

  it('changes nothing on a rejected edit', () => {
    const e: Event = {
      ...caused('drop', T1),
      kind: 'queue.edited',
      edit: { kind: 'drop', task: STYLE, why: 'he said so', origin: ORIGIN },
      outcome: { kind: 'rejected', why: 'already-running', detail: STYLE },
    }
    expect(replay([LOADED, e], SEED).queue.map((t) => t.id)).toContain(STYLE)
  })

  it('remembers an ignored terminal edit once, including across replay', () => {
    const e: Event = {
      ...caused('ignored', T1),
      kind: 'queue.editIgnored',
      edit: { kind: 'amend', task: STYLE, patch: { budget: dollars(20) }, origin: ORIGIN },
      why: 'already-resolved',
    }

    expect(replay([LOADED, e], SEED).ignoredEdits).toHaveLength(1)
    expect(replay([LOADED, e, e], SEED).ignoredEdits).toHaveLength(1)
  })

  it('refuses to drop a running task', () => {
    const e: Event = {
      ...caused('drop', T2),
      kind: 'queue.edited',
      edit: { kind: 'drop', task: GAUNTLET, why: 'he said so', origin: ORIGIN },
      outcome: { kind: 'applied' },
    }
    expect(replay([LOADED, startedGauntlet, e], SEED).queue.map((t) => t.id)).toContain(
      GAUNTLET,
    )
  })
})

describe('starting, adopting and abandoning', () => {
  it('records the task as started', () => {
    expect(replay([LOADED, startedGauntlet], SEED).started).toEqual([GAUNTLET])
  })

  it('records the pane it runs in', () => {
    expect(replay([LOADED, startedGauntlet], SEED).running[0]?.pane).toBe('wG:p1')
  })

  it('stamps the start from the event', () => {
    expect(replay([LOADED, startedGauntlet], SEED).running[0]?.since).toBe(T1)
  })

  it('carries the task the queue holds', () => {
    expect(replay([LOADED, startedGauntlet], SEED).running[0]?.task.budget).toBe(40)
  })

  it('runs nothing the queue does not hold', () => {
    expect(reduce(SEED, startedGauntlet).running).toEqual([])
  })

  it('still records an unqueued task as started', () => {
    expect(reduce(SEED, startedGauntlet).started).toEqual([GAUNTLET])
  })

  it('adopts an orphan into the running set', () => {
    const e: Event = {
      ...caused('adopt', T1),
      kind: 'task.adopted',
      task: STYLE,
      pane: paneId('wS:p1'),
    }
    expect(replay([LOADED, e], SEED).running.map((r) => r.task.id)).toEqual([STYLE])
  })

  it('starts a task once however often it is recorded', () => {
    expect(replay([LOADED, startedGauntlet, startedGauntlet], SEED).started).toHaveLength(1)
  })

  it('runs a task once however often it is recorded', () => {
    expect(replay([LOADED, startedGauntlet, startedGauntlet], SEED).running).toHaveLength(1)
  })

  it('stops running an abandoned task', () => {
    const e: Event = {
      ...caused('gone', T2),
      kind: 'task.abandoned',
      task: GAUNTLET,
      why: 'no-signal-past-backstop',
      lastSignal: { kind: 'file-changed', at: T1 },
    }
    expect(replay([LOADED, startedGauntlet, e], SEED).running).toEqual([])
  })

  it('records why it was abandoned', () => {
    const e: Event = {
      ...caused('gone', T2),
      kind: 'task.abandoned',
      task: GAUNTLET,
      why: 'pane-closed',
      lastSignal: { kind: 'file-changed', at: T1 },
    }
    expect(replay([LOADED, startedGauntlet, e], SEED).abandoned[0]?.why).toBe('pane-closed')
  })
})

describe('a sentinel outranks run state', () => {
  it('records the sentinel', () => {
    expect(replay([LOADED, startedGauntlet, sentinelSeen], SEED).sentinels).toHaveLength(1)
  })

  it('stamps it from the daemon observing it', () => {
    expect(replay([LOADED, sentinelSeen], SEED).sentinels[0]?.seenAt).toBe(T2)
  })

  it('stops running the task whatever else was recorded', () => {
    expect(replay([LOADED, startedGauntlet, sentinelSeen], SEED).running).toEqual([])
  })

  it('marks the task finished in the world', () => {
    expect(replay([LOADED, sentinelSeen], SEED).world.finished).toEqual([GAUNTLET])
  })

  it('keeps a blocked status, so the recap can say the task stopped blocked', () => {
    const blocked: Event = { ...sentinelSeen, status: 'blocked' }
    expect(replay([LOADED, blocked], SEED).sentinels[0]?.status).toBe('blocked')
    expect(replay([LOADED, blocked], SEED).world.finished).toEqual([GAUNTLET])
    expect(replay([LOADED, sentinelSeen], SEED).sentinels[0]).not.toHaveProperty('status')
  })

  it('keeps the first sighting when the file is seen twice', () => {
    const again: Event = { ...sentinelSeen, id: eid('sent2'), at: T2, seenAt: instant(T2 + 1) }
    expect(replay([LOADED, sentinelSeen, again], SEED).sentinels[0]?.seenAt).toBe(T2)
  })

  it('resolves a task run state never recorded as started', () => {
    const view = queueView(replay([LOADED, sentinelSeen], SEED))
    expect(view[0]?.kind).toBe('resolved')
  })
})

describe('the queue view', () => {
  it('reports an untouched task as pending', () => {
    expect(queueView(replay([LOADED], SEED))[1]?.kind).toBe('pending')
  })

  it('reports a started task as running', () => {
    expect(queueView(replay([LOADED, startedGauntlet], SEED))[0]?.kind).toBe('running')
  })

  it('reports a task with a sentinel as resolved', () => {
    expect(queueView(replay([LOADED, startedGauntlet, sentinelSeen], SEED))[0]?.kind).toBe(
      'resolved',
    )
  })

  it('reads the verdict off completionOf', () => {
    const view = queueView(replay([LOADED, startedGauntlet, sentinelSeen], SEED))
    const first = view[0]
    expect(first?.kind === 'resolved' ? first.completion.kind : null).toBe('finished')
  })

  it('carries the outcome the sentinel held', () => {
    const view = queueView(replay([LOADED, sentinelSeen], SEED))
    const first = view[0]
    expect(
      first?.kind === 'resolved' && first.completion.kind === 'finished'
        ? first.completion.outcome
        : null,
    ).toBe('the gauntlet landed')
  })

  it('reports an abandoned task as resolved', () => {
    const gone: Event = {
      ...caused('gone', T2),
      kind: 'task.abandoned',
      task: GAUNTLET,
      why: 'pane-closed',
      lastSignal: { kind: 'file-changed', at: T1 },
    }
    const view = queueView(replay([LOADED, startedGauntlet, gone], SEED))
    expect(view[0]?.kind).toBe('resolved')
  })

  it('names the last signal it saw before abandoning', () => {
    const signal: Event = {
      ...plain('sig', T1),
      kind: 'signal.seen',
      task: GAUNTLET,
      signal: { kind: 'cost-climbed', at: T1 },
    }
    const gone: Event = {
      ...caused('gone', T2),
      kind: 'task.abandoned',
      task: GAUNTLET,
      why: 'pane-closed',
      lastSignal: { kind: 'cost-climbed', at: T1 },
    }
    const view = queueView(replay([LOADED, startedGauntlet, signal, gone], SEED))
    const first = view[0]
    expect(
      first?.kind === 'resolved' && first.completion.kind === 'abandoned'
        ? first.completion.lastSignal.kind
        : null,
    ).toBe('cost-climbed')
  })
})

describe('signals, spend, readings and locks', () => {
  it('collects a signal against its task', () => {
    const e: Event = {
      ...plain('sig', T1),
      kind: 'signal.seen',
      task: GAUNTLET,
      signal: { kind: 'pane-painted', at: T1 },
    }
    expect(reduce(SEED, e).signals[0]?.signals).toHaveLength(1)
  })

  it('adds a second signal to the same task', () => {
    const one: Event = {
      ...plain('s1', T1),
      kind: 'signal.seen',
      task: GAUNTLET,
      signal: { kind: 'pane-painted', at: T1 },
    }
    const two: Event = {
      ...plain('s2', T2),
      kind: 'signal.seen',
      task: GAUNTLET,
      signal: { kind: 'cost-climbed', at: T2 },
    }
    expect(replay([one, two], SEED).signals[0]?.signals).toHaveLength(2)
  })

  it('replaces the spend it last measured', () => {
    const spend = (d: number, at: Instant): Spend => ({
      kind: 'measured',
      dollars: dollars(d),
      from: 'transcript',
      at,
    })
    const one: Event = {
      ...plain('c1', T1),
      kind: 'cost.measured',
      task: GAUNTLET,
      spend: spend(3, T1),
    }
    const two: Event = {
      ...plain('c2', T2),
      kind: 'cost.measured',
      task: GAUNTLET,
      spend: spend(9, T2),
    }
    const measured = replay([one, two], SEED).spend[0]?.spend
    expect(measured?.kind === 'measured' ? measured.dollars : null).toBe(9)
  })

  it('never turns an unmeasured spend into a zero', () => {
    const e: Event = {
      ...plain('c', T1),
      kind: 'cost.measured',
      task: GAUNTLET,
      spend: { kind: 'unmeasured', why: 'the pane dropped the cost field' },
    }
    expect(reduce(SEED, e).spend[0]?.spend.kind).toBe('unmeasured')
  })
})

describe('signals, spend, readings and locks', () => {
  it('adopts the readings it read', () => {
    const e: Event = {
      ...plain('w', T1),
      kind: 'window.read',
      readings: [{ kind: 'absent', source: paneId('wG:p1') }],
    }
    expect(reduce(SEED, e).readings).toHaveLength(1)
  })

  it('adopts none of the readings it ignored', () => {
    const e: Event = {
      ...plain('w', T1),
      kind: 'window.stale_ignored',
      readings: [{ kind: 'absent', source: paneId('wG:p1') }],
      why: 'all-stale',
    }
    expect(reduce(SEED, e).readings).toEqual([])
  })

  it('holds the lock the task took', () => {
    expect(reduce(SEED, lockTaken).locks).toEqual([{ lock: GPU, by: GAUNTLET }])
  })

  it('frees the lock the task released', () => {
    const e: Event = {
      ...caused('unlock', T2),
      kind: 'lock.released',
      lock: GPU,
      task: GAUNTLET,
    }
    expect(replay([lockTaken, e], SEED).locks).toEqual([])
  })

  it('keeps one holder per lock', () => {
    const other: Event = {
      ...caused('lock2', T2),
      kind: 'lock.taken',
      lock: GPU,
      task: STYLE,
    }
    expect(replay([lockTaken, other], SEED).locks).toEqual([{ lock: GPU, by: STYLE }])
  })
})

describe('the outside world', () => {
  it('collects what a source emitted', () => {
    const e: Event = {
      ...plain('src', T1),
      kind: 'source.emitted',
      event: {
        source: sourceId('path'),
        at: T1,
        kind: 'file-appeared',
        payload: { path: 'assets/17/meta.json' },
      },
    }
    expect(reduce(SEED, e).world.signals).toHaveLength(1)
  })

  it('reads a path out of the payload', () => {
    const e: Event = {
      ...plain('src', T1),
      kind: 'source.emitted',
      event: {
        source: sourceId('path'),
        at: T1,
        kind: 'file-appeared',
        payload: { path: 'assets/17/meta.json' },
      },
    }
    expect(reduce(SEED, e).world.paths).toEqual(['assets/17/meta.json'])
  })

  it('takes the path back out when the file is removed', () => {
    const appeared: Event = {
      ...plain('src', T1),
      kind: 'source.emitted',
      event: {
        source: sourceId('path'),
        at: T1,
        kind: 'file-appeared',
        payload: { path: 'var/liveness/worker-alive' },
      },
    }
    const removed: Event = {
      ...plain('src2', T2),
      kind: 'source.emitted',
      event: {
        source: sourceId('path'),
        at: T2,
        kind: 'file-removed',
        payload: { path: 'var/liveness/worker-alive' },
      },
    }
    expect(replay([appeared, removed], SEED).world.paths).toEqual([])
  })
})

describe('the outside world', () => {
  it('leaves every other path where it was when one is removed', () => {
    const at = (s: string, path: string, kind: string): Event => ({
      ...plain(s, T1),
      kind: 'source.emitted',
      event: { source: sourceId('path'), at: T1, kind, payload: { path } },
    })
    const state = replay(
      [
        at('a', 'a.png', 'file-appeared'),
        at('b', 'b.png', 'file-appeared'),
        at('c', 'a.png', 'file-removed'),
      ],
      SEED,
    )
    expect(state.world.paths).toEqual(['b.png'])
  })

  it('still records the removal as a signal', () => {
    const e: Event = {
      ...plain('src', T1),
      kind: 'source.emitted',
      event: { source: sourceId('path'), at: T1, kind: 'file-removed', payload: { path: 'x' } },
    }
    expect(reduce(SEED, e).world.signals).toHaveLength(1)
  })

  it('reads no path out of a payload that carries none', () => {
    const e: Event = {
      ...plain('src', T1),
      kind: 'source.emitted',
      event: { source: sourceId('process'), at: T1, kind: 'process-exited', payload: 0 },
    }
    expect(reduce(SEED, e).world.paths).toEqual([])
  })
})

describe('faults', () => {
  const FAULT: Fault = { kind: 'workspace-locked', path: '/repo/.git/index.lock' }
  const raised: Event = { ...plain('f', T0), kind: 'fault.raised', fault: FAULT }

  it('raises the fault', () => {
    expect(reduce(SEED, raised).fault?.fault.kind).toBe('workspace-locked')
  })

  it('stamps when it was raised', () => {
    expect(reduce(SEED, raised).fault?.since).toBe(T0)
  })

  it('keeps every attempt already made', () => {
    const retried: Event = {
      ...caused('r', T1),
      kind: 'fault.retried',
      attempt: { at: T1, what: 'waited 20s and retried', result: 'still locked' },
    }
    expect(replay([raised, retried], SEED).fault?.attempts).toHaveLength(1)
  })

  it('records the result of an attempt', () => {
    const retried: Event = {
      ...caused('r', T1),
      kind: 'fault.retried',
      attempt: { at: T1, what: 'waited 20s and retried', result: 'still locked' },
    }
    expect(replay([raised, retried], SEED).fault?.attempts[0]?.result).toBe('still locked')
  })

  it('keeps the fault while escalating', () => {
    const escalated: Event = {
      ...caused('e', T2),
      kind: 'fault.escalated',
      prompt: 'recover-unknown-state',
    }
    expect(replay([raised, escalated], SEED).fault).not.toBeNull()
  })

  it('clears the fault', () => {
    const cleared: Event = { ...plain('c', T2), kind: 'fault.cleared' }
    expect(replay([raised, cleared], SEED).fault).toBeNull()
  })

  it('closes the open escalation when a fault clears from the escalating phase', () => {
    const escalated: Event = { ...caused('e', T1), kind: 'fault.escalated', prompt: 'recover-unknown-state' }
    const phase: Event = { ...caused('p', T1), kind: 'phase.entered', from: 'idle', phase: 'escalating' }
    const cleared: Event = { ...plain('c', T2), kind: 'fault.cleared' }
    const state = replay([raised, escalated, phase, cleared], SEED)
    expect(state.fault).toBeNull()
    expect(state.escalation).toBeNull()
  })

  it('ignores a retry against no fault', () => {
    const retried: Event = {
      ...caused('r', T1),
      kind: 'fault.retried',
      attempt: { at: T1, what: 'retried', result: 'nothing to retry' },
    }
    expect(reduce(SEED, retried).fault).toBeNull()
  })
})

describe('open decisions', () => {
  const opened: Event = { ...caused('d1', T0), kind: 'decision.opened', decision: { id: 12 } }

  it('opens one', () => {
    expect(reduce(SEED, opened).openDecisions).toEqual([{ id: 12 }])
  })

  it('opens it once', () => {
    expect(replay([opened, opened], SEED).openDecisions).toHaveLength(1)
  })

  it('closes it', () => {
    const closed: Event = {
      ...caused('d2', T1),
      kind: 'decision.closed',
      decision: { id: 12 },
    }
    expect(replay([opened, closed], SEED).openDecisions).toEqual([])
  })
})

describe('the tail an escalation hands her', () => {
  const many = (n: number): readonly Event[] =>
    Array.from({ length: n }, (_, i): Event => ({
      ...plain(`e${i}`, instant(T0 + i)),
      kind: 'fault.cleared',
    }))

  it('keeps every event while under the limit', () => {
    expect(replay(many(10), SEED).recent).toHaveLength(10)
  })

  it('keeps fifty and no more', () => {
    expect(replay(many(120), SEED).recent).toHaveLength(RECENT_LIMIT)
  })

  it('keeps the last fifty', () => {
    expect(replay(many(120), SEED).recent[RECENT_LIMIT - 1]?.id).toBe('e119')
  })
})

describe('calibration is a projection over the log', () => {
  const sample = (s: string, at: Instant, pct: number, usd: number): Event => ({
    ...plain(s, at),
    kind: 'calibration.sampled',
    percentSpent: percent(pct),
    dollarsSpent: dollars(usd),
  })

  it('falls back to the seed with no samples', () => {
    expect(calibrate([], costPerPoint(0.25)).dollarsPerPoint).toBe(0.25)
  })

  it('says the seed is the basis', () => {
    expect(calibrate([], costPerPoint(0.25)).samples).toBe(0)
  })

  it('fits the rate from the samples', () => {
    const events = [sample('a', T0, 10, 4), sample('b', T1, 20, 8)]
    expect(calibrate(events, costPerPoint(0.25)).dollarsPerPoint).toBe(0.4)
  })

  it('says how many samples it used', () => {
    const events = [sample('a', T0, 10, 4), sample('b', T1, 20, 8)]
    expect(calibrate(events, costPerPoint(0.25)).samples).toBe(1)
  })

  it('ignores events that are not samples', () => {
    expect(calibrate([LOADED, startedGauntlet], costPerPoint(0.25)).samples).toBe(0)
  })

  /**
   * This asserted the opposite until the fold existed: `rate` was the seed and
   * stayed it, so `calibrate` was a projection nothing read and the run spent
   * all night against a config figure in the wrong unit.
   */
  it('moves the run state rate onto the fit the samples show', () => {
    expect(replay([sample('a', T0, 10, 4), sample('b', T1, 20, 8)], SEED).rate).toBe(0.4)
  })

  it('leaves the rate at the seed while nothing has been fitted', () => {
    expect(replay([sample('a', T0, 10, 4)], SEED).rate).toBe(0.39)
  })
})

const line = (e: Event): string => JSON.stringify(e)

describe('replaying lines', () => {
  it('replays a whole log', () => {
    const lines = [LOADED, startedGauntlet].map(line)
    expect(replayLines(lines, SEED).started).toEqual([GAUNTLET])
  })

  it('drops no tail from a whole log', () => {
    const lines = [LOADED, startedGauntlet].map(line)
    expect(replayLines(lines, SEED).droppedTail).toBe(false)
  })

  it('does not apply a duplicated day-over event twice', () => {
    const flagged = line({
      ...plain('day-over', T0),
      kind: 'week.day_over',
      day: 3,
      spentPct: percent(16),
      sharePct: percent(14),
      origin: ORIGIN,
      causedBy: null,
    })

    expect(replayLines([flagged, flagged], SEED).daysOver).toEqual([3])
  })

  it('skips the trailing newline', () => {
    const lines = [line(LOADED), '']
    expect(replayLines(lines, SEED).droppedTail).toBe(false)
  })

  it('drops a truncated final line', () => {
    const lines = [line(LOADED), line(startedGauntlet).slice(0, 20)]
    expect(replayLines(lines, SEED).started).toEqual([])
  })

  it('records that it dropped one', () => {
    const lines = [line(LOADED), line(startedGauntlet).slice(0, 20)]
    expect(replayLines(lines, SEED).droppedTail).toBe(true)
  })

  /**
   * `tokens` arrived on transcript spend after months of `cost.measured` lines
   * that carry none. Such a line folds exactly as it did, and a line that
   * carries them folds the same dollars.
   */
  it('folds a transcript spend written before it carried tokens exactly as it did', () => {
    const before = line({
      ...plain('c1', T1),
      kind: 'cost.measured',
      task: GAUNTLET,
      spend: { kind: 'measured', dollars: dollars(3), from: 'transcript', at: T1 },
    })
    expect(replayLines([before], SEED).spend).toEqual([
      {
        task: GAUNTLET,
        spend: { kind: 'measured', dollars: 3, from: 'transcript', at: T1 },
      },
    ])
  })

  it('folds the same dollars from a transcript spend that carries its tokens', () => {
    const tokens = {
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 41_369,
    }
    const after = line({
      ...plain('c1', T1),
      kind: 'cost.measured',
      task: GAUNTLET,
      spend: { kind: 'measured', dollars: dollars(3), from: 'transcript', at: T1, tokens },
    })
    const folded = replayLines([after], SEED).spend[0]?.spend
    expect(folded?.kind === 'measured' ? folded.dollars : null).toBe(3)
    expect(
      folded?.kind === 'measured' && folded.from === 'transcript' && folded.tokens,
    ).toEqual(tokens)
  })
})

describe('replaying lines', () => {
  it('drops a truncated line followed only by a newline', () => {
    const lines = [line(LOADED), line(startedGauntlet).slice(0, 20), '']
    expect(replayLines(lines, SEED).droppedTail).toBe(true)
  })

  it('refuses a malformed line that is not the last', () => {
    const lines = [line(LOADED), '{"kind":', line(startedGauntlet)]
    expect(() => replayLines(lines, SEED)).toThrow(MalformedLogLine.unparseable(2))
  })

  it('refuses a line that is not an object', () => {
    const lines = [line(LOADED), '17']
    expect(() => replayLines(lines, SEED)).toThrow(MalformedLogLine.notAnObject(2))
  })

  it('refuses a line carrying no kind', () => {
    const lines = [line(LOADED), '{"id":"e1"}']
    expect(() => replayLines(lines, SEED)).toThrow(MalformedLogLine.noKind(2))
  })

  it('refuses an event kind it does not know', () => {
    const lines = [line(LOADED), '{"kind":"run.exploded"}']
    expect(() => replayLines(lines, SEED)).toThrow(
      MalformedLogLine.unknownKind(2, 'run.exploded'),
    )
  })

  it('skips and counts what it cannot read for a view, and folds the rest', () => {
    const bad = ['{"kind":', 'null', '17', '{"id":"e1"}', '{"kind":"run.exploded"}', '{"kind":"pool.budget_read","pool":"codex"}']
    const { state, damaged } = replayReadableLines([line(LOADED), ...bad, line(startedGauntlet), '{"kind":'], SEED)
    expect(damaged).toBe(bad.length)
    expect(state).toEqual({ ...replayLines([line(LOADED), line(startedGauntlet)], SEED), droppedTail: true })
  })

  it('knows the kinds it reduces', () => {
    expect(isEventKind('sentinel.seen')).toBe(true)
  })

  it('does not know a kind it cannot reduce', () => {
    expect(isEventKind('run.exploded')).toBe(false)
  })
})

const anEventId = fc.integer({ min: 0, max: 999 }).map((n) => eventId(`e${n}`))
const anInstant = fc
  .integer({ min: 1_787_000_000_000, max: 1_788_000_000_000 })
  .map((n) => instant(n))
const aTaskId = fc.constantFrom(GAUNTLET, STYLE)
const aPhase = fc.constantFrom<Phase>(...PHASES)

const caughtBy = (id: EventId, at: Instant) => ({ id, at, origin: ORIGIN, causedBy: null })

const anEvent: fc.Arbitrary<Event> = fc.oneof(
  fc.tuple(anEventId, anInstant, aPhase, aPhase).map(([id, at, phase, from]): Event => ({
    ...caughtBy(id, at),
    kind: 'phase.entered',
    phase,
    from,
  })),
  fc.tuple(anEventId, anInstant).map(([id, at]): Event => ({
    ...caughtBy(id, at),
    kind: 'queue.loaded',
    tasks: [gauntlet, style],
  })),
  fc.tuple(anEventId, anInstant, aTaskId).map(([id, at, task]): Event => ({
    ...caughtBy(id, at),
    kind: 'task.started',
    task,
    pane: paneId('wG:p1'),
  })),
  fc.tuple(anEventId, anInstant, aTaskId).map(([id, at, task]): Event => ({
    id,
    at,
    kind: 'sentinel.seen',
    task,
    seenAt: at,
    outcome: 'done',
    next: null,
  })),
  fc.tuple(anEventId, anInstant, aTaskId).map(([id, at, task]): Event => ({
    id,
    at,
    kind: 'signal.seen',
    task,
    signal: { kind: 'pane-painted', at },
  })),
  fc.tuple(anEventId, anInstant, aTaskId).map(([id, at, task]): Event => ({
    ...caughtBy(id, at),
    kind: 'lock.taken',
    lock: GPU,
    task,
  })),
  fc.tuple(anEventId, anInstant, aTaskId).map(([id, at, task]): Event => ({
    ...caughtBy(id, at),
    kind: 'lock.released',
    lock: GPU,
    task,
  })),
  fc.tuple(anEventId, anInstant, fc.integer({ min: 1, max: 30 })).map(([id, at, n]): Event => ({
    ...caughtBy(id, at),
    kind: 'decision.opened',
    decision: { id: n },
  })),
  fc.tuple(anEventId, anInstant, fc.integer({ min: 1, max: 30 })).map(([id, at, n]): Event => ({
    ...caughtBy(id, at),
    kind: 'decision.closed',
    decision: { id: n },
  })),
  fc
    .tuple(
      anEventId,
      anInstant,
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: 0, max: 400 }),
    )
    .map(([id, at, pct, usd]): Event => ({
      id,
      at,
      kind: 'calibration.sampled',
      percentSpent: percent(pct),
      dollarsSpent: dollars(usd),
    })),
  fc.tuple(anEventId, anInstant, anInstant).map(([id, at, until]): Event => ({
    ...caughtBy(id, at),
    kind: 'run.held',
    until,
    why: 'usage-limit',
  })),
)

const someEvents = fc.array(anEvent, { maxLength: 40 })

describe('the reducer, as a property', () => {
  it('gives the same answer twice for the same input', () => {
    fc.assert(
      fc.property(anEvent, (event) => {
        expect(reduce(SEED, event)).toEqual(reduce(SEED, event))
      }),
    )
  })

  it('gives the same answer twice for the same log', () => {
    fc.assert(
      fc.property(someEvents, (events) => {
        expect(replay(events, SEED)).toEqual(replay(events, SEED))
      }),
    )
  })

  it('replays a prefix then the remainder to the same state as the whole', () => {
    fc.assert(
      fc.property(someEvents, fc.nat(), (events, cut) => {
        const at = cut % (events.length + 1)
        const whole = replay(events, SEED)
        const split = replay(events.slice(at), replay(events.slice(0, at), SEED))
        expect(split).toEqual(whole)
      }),
    )
  })

  it('reads a serialized log back to the state that wrote it', () => {
    fc.assert(
      fc.property(someEvents, (events) => {
        const lines = events.map((e) => JSON.stringify(e))
        expect(replayLines(lines, SEED)).toEqual(replay(events, SEED))
      }),
    )
  })
})

describe('dropping a truncated tail, as a property', () => {
  const truncated = fc
    .tuple(someEvents, anEvent, fc.nat())
    .map(([events, tail, cut]): { lines: string[]; kept: readonly Event[] } => {
      const rendered = JSON.stringify(tail)
      const keep = 1 + (cut % (rendered.length - 1))
      return {
        lines: [...events.map((e) => JSON.stringify(e)), rendered.slice(0, keep)],
        kept: events,
      }
    })

  it('lands on the state the untruncated lines give', () => {
    fc.assert(
      fc.property(truncated, ({ lines, kept }) => {
        expect(replayLines(lines, SEED)).toEqual({ ...replay(kept, SEED), droppedTail: true })
      }),
    )
  })

  it('drops nothing when the tail is already gone', () => {
    fc.assert(
      fc.property(truncated, ({ lines }) => {
        const shortened = lines.slice(0, -1)
        expect(replayLines(shortened, SEED).droppedTail).toBe(false)
      }),
    )
  })

  it('gives the same state whether the tail is there or not', () => {
    fc.assert(
      fc.property(truncated, ({ lines }) => {
        const once = replayLines(lines, SEED)
        const again = replayLines(lines.slice(0, -1), SEED)
        expect({ ...once, droppedTail: false }).toEqual(again)
      }),
    )
  })
})

describe('a condition that keeps re-raising itself', () => {
  const refused: Fault = { kind: 'harness-unreachable', detail: 'socket refused' }
  const other: Fault = { kind: 'workspace-locked', path: '.git/index.lock' }

  const raise = (id: string, at: Instant, fault: Fault): Event => ({
    id: eventId(id),
    at,
    kind: 'fault.raised',
    fault,
  })

  const retried = (id: string, at: Instant): Event => ({
    id: eventId(id),
    at,
    origin: { kind: 'core', rule: ruleId('degraded') },
    causedBy: null,
    kind: 'fault.retried',
    attempt: { at, what: 'waited out backoff 1', result: 'still standing' },
  })

  const seed = SEED

  it('keeps the attempts it has already spent', () => {
    const after = replay(
      [
        raise('e1', instant(1), refused),
        retried('e2', instant(2)),
        raise('e3', instant(3), refused),
      ],
      seed,
    )
    expect(after.fault?.attempts).toHaveLength(1)
  })

  it('keeps when the condition first stood, so the backoff is anchored', () => {
    const after = replay(
      [raise('e1', instant(1), refused), raise('e2', instant(9), refused)],
      seed,
    )
    expect(after.fault?.since).toBe(1)
  })

  it('takes the newest detail, because the condition may say more', () => {
    const after = replay(
      [
        raise('e1', instant(1), refused),
        raise('e2', instant(2), { kind: 'harness-unreachable', detail: 'and again' }),
      ],
      seed,
    )
    expect(
      after.fault?.fault.kind === 'harness-unreachable' ? after.fault.fault.detail : null,
    ).toBe('and again')
  })

  it('starts over for a different condition, because its budget is its own', () => {
    const after = replay(
      [
        raise('e1', instant(1), refused),
        retried('e2', instant(2)),
        raise('e3', instant(3), other),
      ],
      seed,
    )
    expect(after.fault?.attempts).toHaveLength(0)
  })

  it('still records every raise in the history a recap reads', () => {
    const after = replay(
      [raise('e1', instant(1), refused), raise('e2', instant(2), refused)],
      seed,
    )
    expect(after.faults).toHaveLength(2)
  })
})

/**
 * **An escalation is answered only by what arrives after it was asked.**
 *
 * Until 11 September an answer with no escalation open was held, and the next
 * escalation opened holding it — M4-11's fix for an answer that raced ahead of
 * `fault.escalated`. That race closed the same day, when the ask started being
 * recorded before it is put, and what the hold caught from then on was answers
 * to other questions. On 11 September it seeded a `status-line-unparseable`
 * escalation with the 3:35 AM `queue-empty` answer, which closed it eighteen
 * seconds after the ask and was filed as its proposed handling.
 */
describe('an answer that reaches the log with no escalation open', () => {
  const accepted = (id: string, at: Instant, what = 'the early answer'): Event => ({
    id: eventId(id),
    at,
    origin: ORIGIN,
    causedBy: null,
    kind: 'recovery.accepted',
    commands: [],
    what,
  })

  const escalated = (id: string, at: Instant): Event => ({
    id: eventId(id),
    at,
    origin: ORIGIN,
    causedBy: null,
    kind: 'fault.escalated',
    prompt: 'recover-unknown-state',
  })

  it('answers nothing, and stays in the tail an escalation hands her', () => {
    const after = replay([accepted('e1', instant(1))], SEED)
    expect(after.escalation).toBeNull()
    expect(after.recent.map((e) => e.kind)).toContain('recovery.accepted')
  })

  it('is not what the next escalation opens holding', () => {
    const after = replay([accepted('e1', instant(1)), escalated('e2', instant(2))], SEED)
    expect(after.escalation?.answers).toEqual([])
  })

  it('does not stand in for the answer the escalation gets', () => {
    const after = replay(
      [
        accepted('e1', instant(1)),
        escalated('e2', instant(2)),
        accepted('e3', instant(3), 'the answer to this one'),
      ],
      SEED,
    )
    const answers = after.escalation?.answers ?? []
    expect(answers.map((a) => (a.kind === 'recovered' ? a.what : a.kind))).toEqual([
      'the answer to this one',
    ])
  })

  it('still lands directly on an escalation that was already open', () => {
    const after = replay([escalated('e1', instant(1)), accepted('e2', instant(2))], SEED)
    expect(after.escalation?.answers).toHaveLength(1)
  })
})

describe('replaying a cut or long log', () => {
  it('drops a truncated final line that blank lines follow', () => {
    const lines = [line(LOADED), line(startedGauntlet).slice(0, 20), '', '  ']
    expect(replayLines(lines, SEED).droppedTail).toBe(true)
  })

  it('refuses a truncated line in the middle of the log', () => {
    const lines = [line(LOADED), line(startedGauntlet).slice(0, 20), line(startedGauntlet)]
    expect(() => replayLines(lines, SEED)).toThrow(MalformedLogLine)
  })

  /**
   * A daemon replays its own log and every sibling run's several times a tick. Asking per line whether
   * only blank lines follow read the rest of the log each time: 7.8 s for one 59,605-line night.
   */
  it('reads each line a fixed number of times, however long the log', () => {
    const count = 2_000
    const filled = Array.from({ length: count }, () => line(LOADED))
    let reads = 0
    const counted = new Proxy(filled, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1
        return Reflect.get(target, key, receiver)
      },
    })

    replayLines(counted, SEED)

    expect(reads).toBeLessThanOrEqual(3 * count)
  })
})
