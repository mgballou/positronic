import { describe, expect, it } from 'vitest'

import type { RunEvidence, SentinelIndex, Signal } from '../src/completion.js'
import { completionOf, quietOf } from '../src/completion.js'
import { instant, mins, taskId } from '../src/primitives.js'

const TASK = taskId('completion-depth-task')
const UNKNOWN = taskId('completion-depth-unknown')
const START = instant(1_788_069_600_000)
const LAST = instant(1_788_070_051_000)
const PAST_BACKSTOP = instant(1_788_072_720_000)

const signals: readonly Signal[] = [
  { kind: 'went-working', at: START },
  { kind: 'file-changed', at: LAST },
]

const evidence = (over: Partial<RunEvidence> = {}): RunEvidence => ({
  idleSpan: mins(20),
  queue: [{ id: TASK, minutes: mins(40) }],
  started: [TASK],
  running: [{ task: { id: TASK }, since: START }],
  signals: [{ task: TASK, signals }],
  ...over,
})

const sentinel = (seenAt: number, outcome?: string): SentinelIndex => [
  outcome === undefined
    ? { task: TASK, seenAt: instant(seenAt) }
    : { task: TASK, seenAt: instant(seenAt), outcome },
]

describe('completion depth', () => {
  it('does not treat a missing sentinel for an unknown task as a completion', () => {
    expect(completionOf(UNKNOWN, [], evidence(), PAST_BACKSTOP)).toEqual({
      kind: 'never-started',
    })
  })

  it.each([
    ['malformed', 'sentinel JSON did not parse'],
    ['refused', 'permission denied while reading sentinel'],
  ])('treats a %s sentinel as unreadable evidence', (_kind, unreadable) => {
    const sentinels: SentinelIndex = [
      { task: TASK, seenAt: START, unreadable },
    ]

    expect(completionOf(TASK, sentinels, evidence(), PAST_BACKSTOP).kind).toBe(
      'abandoned',
    )
  })

  it('returns the same finish when a settled task is checked again', () => {
    const sentinels = sentinel(1_788_070_000_000, 'done')
    const first = completionOf(TASK, sentinels, evidence(), PAST_BACKSTOP)
    const second = completionOf(TASK, sentinels, evidence(), PAST_BACKSTOP)

    expect(first).toEqual({
      kind: 'finished',
      at: instant(1_788_070_000_000),
      outcome: 'done',
      next: null,
    })
    expect(second).toEqual(first)
  })

  it('uses the earliest signal as the start when run state has no running record', () => {
    const outOfOrder: readonly Signal[] = [
      { kind: 'file-changed', at: LAST },
      { kind: 'went-working', at: START },
      { kind: 'file-changed', at: LAST },
    ]
    const now = instant(START + mins(45))
    const result = completionOf(
      TASK,
      [],
      evidence({ running: [], signals: [{ task: TASK, signals: outOfOrder }] }),
      now,
    )

    expect(result).toEqual({
      kind: 'abandoned',
      at: now,
      why: 'no-signal-past-backstop',
      lastSignal: signals[1],
    })
  })

  it('extends the backstop by time spent held only when the hold has a start time', () => {
    const reset = instant(START + mins(20))
    const paidHold = [{ task: TASK, since: instant(START + mins(10)), until: reset, owed: false }]
    const oldHold = [{ task: TASK, until: reset, owed: false }]
    const now = instant(START + mins(45))

    expect(
      completionOf(TASK, [], evidence({ limited: paidHold }), now),
    ).toEqual({ kind: 'held', reason: 'still-working' })
    expect(
      completionOf(TASK, [], evidence({ limited: oldHold }), now).kind,
    ).toBe('abandoned')
  })
})

describe('quiet completion depth', () => {
  it('measures the quiet span from the latest of multiple usage holds', () => {
    const latestHold = instant(START + mins(15))
    const result = quietOf(
      TASK,
      evidence({
        limited: [
          { task: TASK, until: instant(START + mins(5)), owed: false },
          { task: TASK, until: latestHold, owed: false },
        ],
      }),
      instant(START + mins(25)),
      false,
    )

    expect(result).toEqual({ kind: 'moving' })
  })

  it('measures a second quiet period from the latest nudge', () => {
    const result = quietOf(
      TASK,
      {
        ...evidence(),
        nudged: [
          { task: TASK, at: instant(START + mins(2)) },
          { task: TASK, at: instant(START + mins(10)) },
        ],
      },
      instant(START + mins(29)),
      false,
    )

    expect(result).toEqual({ kind: 'moving' })
  })
})
