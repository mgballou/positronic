import { describe, expect, it } from 'vitest'

import type { CheckEvidence, RunEvidence, SentinelIndex, Signal } from '../src/completion.js'
import { checkProblemsOf, completionOf } from '../src/completion.js'
import { instant, mins, paneId, taskId } from '../src/primitives.js'

const TASK = taskId('constructed-abandoned-task')
const OTHER = taskId('threejs-gauntlet-vs-the-pipeline')

const STARTED = instant(1_788_069_600_000)
const LAST = instant(1_788_070_051_000)
const PAST_BACKSTOP = instant(1_788_072_720_000)
const INSIDE_BACKSTOP = instant(1_788_070_800_000)

const SIGNALS: readonly Signal[] = [
  { kind: 'went-working', at: instant(1_788_069_612_000) },
  { kind: 'pane-painted', at: instant(1_788_069_820_000) },
  { kind: 'cost-climbed', at: instant(1_788_069_965_000) },
  { kind: 'file-changed', at: LAST },
]

const evidence = (over: Partial<RunEvidence> = {}): RunEvidence => ({
  idleSpan: mins(20),
  queue: [{ id: TASK, minutes: mins(40) }],
  started: [TASK],
  running: [{ task: { id: TASK }, since: STARTED }],
  signals: [{ task: TASK, signals: SIGNALS }],
  ...over,
})

const sentinel = (at: number, outcome?: string, next?: string | null): SentinelIndex => [
  outcome === undefined
    ? { task: TASK, seenAt: instant(at) }
    : { task: TASK, seenAt: instant(at), outcome, next: next ?? null },
]

describe('a sentinel outranks everything run state says', () => {
  it('finishes a task whose sentinel is on disk', () => {
    expect(
      completionOf(TASK, sentinel(1_788_070_000_000), evidence(), PAST_BACKSTOP).kind,
    ).toBe('finished')
  })

  it('stamps the finish from the daemon observing it', () => {
    const c = completionOf(TASK, sentinel(1_788_070_000_000), evidence(), PAST_BACKSTOP)
    expect(c.kind === 'finished' ? c.at : null).toBe(1_788_070_000_000)
  })

  it('finishes a task run state never recorded as started', () => {
    const c = completionOf(
      TASK,
      sentinel(1_788_070_000_000),
      evidence({ started: [] }),
      PAST_BACKSTOP,
    )
    expect(c.kind).toBe('finished')
  })

  it('carries the outcome prose the file held', () => {
    const c = completionOf(
      TASK,
      sentinel(1_788_070_000_000, 'merged'),
      evidence(),
      PAST_BACKSTOP,
    )
    expect(c.kind === 'finished' ? c.outcome : null).toBe('merged')
  })

  it('carries the suggested next step', () => {
    const c = completionOf(
      TASK,
      sentinel(1_788_070_000_000, 'merged', 'deploy'),
      evidence(),
      PAST_BACKSTOP,
    )
    expect(c.kind === 'finished' ? c.next : undefined).toBe('deploy')
  })

  it('reports no next step rather than inventing one', () => {
    const c = completionOf(TASK, sentinel(1_788_070_000_000), evidence(), PAST_BACKSTOP)
    expect(c.kind === 'finished' ? c.next : undefined).toBeNull()
  })
})

describe('a task nobody started', () => {
  it('never started', () => {
    expect(completionOf(OTHER, [], evidence(), PAST_BACKSTOP).kind).toBe('never-started')
  })
})

describe('a task that is still moving', () => {
  it('holds while a signal moved inside the idle span', () => {
    const c = completionOf(TASK, [], evidence(), instant(LAST + mins(5)))
    expect(c.kind).toBe('held')
  })

  it('says it is still working', () => {
    const c = completionOf(TASK, [], evidence(), instant(LAST + mins(5)))
    expect(c.kind === 'held' ? c.reason : null).toBe('still-working')
  })

  it('holds while the backstop has not passed, however still the signals are', () => {
    expect(completionOf(TASK, [], evidence(), INSIDE_BACKSTOP).kind).toBe('held')
  })

  // the plan is for planning; the backstop is still `minutes`.
  it('does not use plan minutes as the backstop', () => {
    const planned = { id: TASK, minutes: mins(40), planMinutes: mins(5) }
    expect(completionOf(TASK, [], evidence({ queue: [planned] }), INSIDE_BACKSTOP).kind).toBe('held')
  })
})

describe('a task that started and never wrote a sentinel', () => {
  it('is abandoned, not never-started', () => {
    expect(completionOf(TASK, [], evidence(), PAST_BACKSTOP).kind).toBe('abandoned')
  })

  it('names the last signal seen', () => {
    const c = completionOf(TASK, [], evidence(), PAST_BACKSTOP)
    expect(c.kind === 'abandoned' ? c.lastSignal.kind : null).toBe('file-changed')
  })

  it('stamps the last signal', () => {
    const c = completionOf(TASK, [], evidence(), PAST_BACKSTOP)
    expect(c.kind === 'abandoned' ? c.lastSignal.at : null).toBe(LAST)
  })

  it('says why', () => {
    const c = completionOf(TASK, [], evidence(), PAST_BACKSTOP)
    expect(c.kind === 'abandoned' ? c.why : null).toBe('no-signal-past-backstop')
  })

  it('stamps the abandonment when the daemon judged it', () => {
    const c = completionOf(TASK, [], evidence(), PAST_BACKSTOP)
    expect(c.kind === 'abandoned' ? c.at : null).toBe(PAST_BACKSTOP)
  })

  it('treats the start itself as the signal when nothing else was recorded', () => {
    const c = completionOf(TASK, [], evidence({ signals: [] }), PAST_BACKSTOP)
    expect(c.kind === 'abandoned' ? c.lastSignal.kind : null).toBe('went-working')
  })
})

describe('a task the run has no start time for', () => {
  it('holds rather than judging', () => {
    const c = completionOf(TASK, [], evidence({ running: [], signals: [] }), PAST_BACKSTOP)
    expect(c.kind).toBe('held')
  })
})

describe('a running task the queue no longer lists', () => {
  it('holds, because there is no backstop to be past', () => {
    const c = completionOf(TASK, [], evidence({ queue: [] }), PAST_BACKSTOP)
    expect(c.kind).toBe('held')
  })
})

describe('the pane is not evidence', () => {
  it('does not finish a task because its pane went idle', () => {
    const c = completionOf(
      TASK,
      [],
      evidence({ running: [{ task: { id: TASK }, since: STARTED }] }),
      instant(LAST + mins(1)),
    )
    expect(c.kind).not.toBe('finished')
  })
})

describe('paneId is not a taskId', () => {
  it('finds nothing for a pane-shaped lookup', () => {
    expect(completionOf(taskId(paneId('wX:p1')), [], evidence(), PAST_BACKSTOP).kind).toBe(
      'never-started',
    )
  })
})

/**
 * §5.2 says the sentinel is the sole evidence a task finished, and the
 * corollary nobody wrote down is that the evidence has to be legible. A record
 * the workspace marked `unreadable` is a file it found and could not read a
 * finish out of, so it closes nothing here and the supervisor raises it.
 */
describe('a sentinel the workspace could not read', () => {
  const unreadable: SentinelIndex = [
    {
      task: TASK,
      seenAt: instant(1_788_070_000_000),
      unreadable: 'alpha.json carries no outcome',
    },
  ]

  it('does not finish the task', () => {
    expect(completionOf(TASK, unreadable, evidence(), INSIDE_BACKSTOP).kind).not.toBe(
      'finished',
    )
  })

  it('leaves the task reading exactly as it would with no sentinel at all', () => {
    expect(completionOf(TASK, unreadable, evidence(), INSIDE_BACKSTOP)).toEqual(
      completionOf(TASK, [], evidence(), INSIDE_BACKSTOP),
    )
    expect(completionOf(TASK, unreadable, evidence(), PAST_BACKSTOP)).toEqual(
      completionOf(TASK, [], evidence(), PAST_BACKSTOP),
    )
  })

  /** It abandons at the backstop rather than hanging, which is the honest end. */
  it('abandons at the backstop, having never been reported on', () => {
    expect(completionOf(TASK, unreadable, evidence(), PAST_BACKSTOP).kind).toBe('abandoned')
  })

  it('does not stop a readable one for the same task being read', () => {
    const both: SentinelIndex = [
      ...unreadable,
      { task: TASK, seenAt: instant(1_788_070_500_000), outcome: 'done', next: null },
    ]
    const done = completionOf(TASK, both, evidence(), PAST_BACKSTOP)
    expect(done.kind).toBe('finished')
    expect(done.kind === 'finished' && done.outcome).toBe('done')
  })
})

describe('a brief that requires checks is not finished by a bare sentinel', () => {
  const SEEN = instant(1_788_070_000_000)
  const required = (fullFlow: string | null): RunEvidence =>
    evidence({ checksRequired: [{ task: TASK, fullFlow }] })
  const checked = (checks: readonly CheckEvidence[]): SentinelIndex => [
    { task: TASK, seenAt: SEEN, outcome: 'merged', next: null, checks },
  ]
  const selfCheck: CheckEvidence = { kind: 'self-check', name: 'against the brief', result: 'passed' }
  const fullFlow: CheckEvidence = { kind: 'full-flow', name: 'install and start', result: 'passed' }

  it('leaves a sentinel with no self-check unchecked', () => {
    expect(completionOf(TASK, sentinel(SEEN, 'merged'), required(null), PAST_BACKSTOP)).toEqual({
      kind: 'unchecked',
      at: SEEN,
      outcome: 'merged',
      next: null,
      problems: [{ kind: 'missing-self-check' }],
    })
  })

  it('leaves a failed self-check unchecked', () => {
    const c = completionOf(
      TASK,
      checked([{ ...selfCheck, result: 'failed' }]),
      required(null),
      PAST_BACKSTOP,
    )
    expect(c.kind === 'unchecked' ? c.problems : null).toEqual([
      { kind: 'failed-check', name: 'against the brief' },
    ])
  })

  it('requires the full flow the brief names to have run', () => {
    const c = completionOf(TASK, checked([selfCheck]), required('install and start'), PAST_BACKSTOP)
    expect(c.kind === 'unchecked' ? c.problems : null).toEqual([
      { kind: 'missing-full-flow', name: 'install and start' },
    ])
  })

  it('leaves a failed full flow unchecked', () => {
    const c = completionOf(
      TASK,
      checked([selfCheck, { ...fullFlow, result: 'failed' }]),
      required('install and start'),
      PAST_BACKSTOP,
    )
    expect(c.kind === 'unchecked' ? c.problems : null).toEqual([
      { kind: 'failed-check', name: 'install and start' },
    ])
  })

  it('finishes once the self-check and named full flow have passed', () => {
    expect(
      completionOf(TASK, checked([selfCheck, fullFlow]), required('install and start'), PAST_BACKSTOP),
    ).toEqual({ kind: 'finished', at: SEEN, outcome: 'merged', next: null })
  })

  it('finishes a task whose brief requires no checks on its sentinel alone', () => {
    expect(
      completionOf(
        TASK,
        sentinel(SEEN),
        evidence({ checksRequired: [{ task: OTHER, fullFlow: null }] }),
        PAST_BACKSTOP,
      ).kind,
    ).toBe('finished')
  })
})

describe('checkProblemsOf', () => {
  it('reports every problem at once', () => {
    expect(
      checkProblemsOf({ task: TASK, fullFlow: 'release' }, [
        { kind: 'full-flow', name: 'other', result: 'failed' },
      ]),
    ).toEqual([
      { kind: 'missing-self-check' },
      { kind: 'missing-full-flow', name: 'release' },
      { kind: 'failed-check', name: 'other' },
    ])
  })
})
