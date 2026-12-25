/**
 * `quietOf` — a task gone quiet inside its backstop is nudged, then let go.
 *
 * The row is `st-tripo-amara-in-the-fight` from `2026-10-02-midnight`: a
 * 150-minute budget, a last paint at 00:24, abandoned at 02:35.
 */

import { describe, expect, it } from 'vitest'

import type { QuietEvidence } from '../src/completion.js'
import { completionOf, quietOf } from '../src/completion.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import type { EventDraft } from '../src/event.js'
import {
  agentName,
  costPerPoint,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'

const TASK = taskId('st-tripo-amara-in-the-fight')
const STARTED = instant(Date.UTC(2026, 9, 2, 4, 5))
const LAST_PAINT = instant(STARTED + mins(19))
const at = (minutesAfterStart: number) => instant(STARTED + mins(minutesAfterStart))

const evidence = (over: Partial<QuietEvidence> = {}): QuietEvidence => ({
  idleSpan: mins(20),
  queue: [{ id: TASK, minutes: mins(150) }],
  started: [TASK],
  running: [{ task: { id: TASK }, since: STARTED }],
  signals: [{ task: TASK, signals: [{ kind: 'pane-painted', at: LAST_PAINT }] }],
  ...over,
})

describe('a task quiet inside its backstop', () => {
  it('is left alone while a signal moved inside idleSpan', () => {
    expect(quietOf(TASK, evidence(), at(38), false).kind).toBe('moving')
  })

  it('is nudged once idleSpan has passed with nothing moving', () => {
    expect(quietOf(TASK, evidence(), at(39), false).kind).toBe('nudge')
  })

  it('is left alone, however quiet, while its pane reads working', () => {
    expect(quietOf(TASK, evidence(), at(90), true).kind).toBe('moving')
  })

  it('is given idleSpan after the nudge before it is let go', () => {
    const nudged = evidence({ nudged: [{ task: TASK, at: at(40) }] })
    expect(quietOf(TASK, nudged, at(59), false).kind).toBe('moving')
    expect(quietOf(TASK, nudged, at(60), false).kind).toBe('abandon')
  })

  it('is let go carrying the last signal it showed', () => {
    const nudged = evidence({ nudged: [{ task: TASK, at: at(40) }] })
    const q = quietOf(TASK, nudged, at(60), false)
    expect(q.kind === 'abandon' ? q.lastSignal : null).toEqual({
      kind: 'pane-painted',
      at: LAST_PAINT,
    })
  })
})

describe('a task held for a usage limit', () => {
  const held = (owed: boolean): QuietEvidence =>
    evidence({ limited: [{ task: TASK, until: at(120), owed }] })

  it('is neither nudged nor let go before the hold ends', () => {
    expect(quietOf(TASK, held(true), at(119), false).kind).toBe('held-for-limit')
  })

  it('is owed one continue once the hold has passed', () => {
    expect(quietOf(TASK, held(true), at(120), false).kind).toBe('continue')
  })

  it('is read as quiet from the end of the hold once the continue is paid', () => {
    expect(quietOf(TASK, held(false), at(139), false).kind).toBe('moving')
    expect(quietOf(TASK, held(false), at(140), false).kind).toBe('nudge')
  })

  it('does not count a nudge made before the hold', () => {
    const before = evidence({
      nudged: [{ task: TASK, at: at(40) }],
      limited: [{ task: TASK, until: at(120), owed: false }],
    })
    expect(quietOf(TASK, before, at(140), false).kind).toBe('nudge')
  })
})

/**
 * `completionOf` and the same hold. On `2026-10-03-midnight` `quietOf` held
 * three limited Codex rows and this abandoned them at their backstops, before
 * the reset, so the `continue` they were owed was never sent.
 */
describe('a task held for a usage limit, at its backstop', () => {
  /** A 30-minute row, quiet from minute 19, held from minute 25 until minute 120. */
  const short = (owed: boolean, over: Partial<QuietEvidence> = {}): QuietEvidence =>
    evidence({
      queue: [{ id: TASK, minutes: mins(30) }],
      limited: [{ task: TASK, until: at(120), owed, since: at(25) }],
      ...over,
    })
  const done = (run: QuietEvidence, minute: number) => completionOf(TASK, [], run, at(minute))

  it('is abandoned at its backstop with no hold, as before', () => {
    expect(done(short(true, { limited: [] }), 50).kind).toBe('abandoned')
  })

  it('is held, not abandoned, past its backstop while the hold stands', () => {
    expect(done(short(true), 119)).toEqual({ kind: 'held', reason: 'usage-limit' })
  })

  it('is held while the continue is still owed after the hold', () => {
    expect(done(short(true), 125)).toEqual({ kind: 'held', reason: 'usage-limit' })
  })

  it('gets back the minutes it spent held once the continue is paid', () => {
    /** Thirty minutes plus the 95 held: the backstop is minute 125. */
    expect(done(short(false), 124).kind).toBe('held')
    expect(done(short(false), 126).kind).toBe('abandoned')
  })

  it('counts overlapping holds once', () => {
    const twice = short(false, {
      limited: [
        { task: TASK, until: at(120), owed: false, since: at(25) },
        { task: TASK, until: at(100), owed: false, since: at(60) },
      ],
    })
    expect(done(twice, 124).kind).toBe('held')
    expect(done(twice, 126).kind).toBe('abandoned')
  })

  it('is not held past the deadline, and its backstop stops there', () => {
    const late = short(true, { deadline: at(90) })
    expect(done(late, 89).kind).toBe('held')
    expect(done(late, 90).kind).toBe('abandoned')
  })
})

const SEED = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: at(600),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const fold = (events: readonly EventDraft[]) =>
  events.reduce(
    (s, e, i) => reduce(s, { ...e, id: eventId(String(i + 1).padStart(12, '0')) }),
    EMPTY_RUN_STATE(SEED),
  )
const MACHINE = { kind: 'schedule' } as const

describe('the folds behind it', () => {
  const limited: EventDraft = {
    at: at(60),
    kind: 'task.limited',
    task: TASK,
    pane: paneId('w1:p1'),
    resets: at(110),
    until: at(120),
    detail: 'You’ve hit your usage limit.',
    origin: MACHINE,
    causedBy: null,
  }

  it('records a nudge', () => {
    const state = fold([
      {
        at: at(40),
        kind: 'task.nudged',
        task: TASK,
        attempt: 1,
        origin: MACHINE,
        causedBy: null,
      },
    ])
    expect(state.nudged).toEqual([{ task: TASK, at: at(40) }])
  })

  it('holds a limited task and owes it a continue', () => {
    expect(fold([limited]).limited).toEqual([
      { task: TASK, until: at(120), owed: true, since: at(60), resetAt: limited.resets },
    ])
  })

  it('pays the continue when continue-after-limit is sent to the task', () => {
    const state = fold([
      limited,
      {
        at: at(120),
        kind: 'prompt.sent',
        prompt: 'continue-after-limit',
        to: agentName(String(TASK)),
        slots: {},
        origin: MACHINE,
        causedBy: null,
      },
    ])
    expect(state.limited).toEqual([{ task: TASK, until: at(120), owed: false, since: at(60), resetAt: limited.resets, continuedAt: at(120) }])
  })

  it('holds a pane on the Claude menu without owing it anything', () => {
    const state = fold([
      {
        at: at(60),
        kind: 'block.held',
        task: TASK,
        pane: paneId('w1:p1'),
        window: 'five-hour',
        resets: at(110),
        until: at(120),
      },
    ])
    expect(state.limited).toEqual([{ task: TASK, until: at(120), owed: false, since: at(60), resetAt: at(110) }])
  })
})

describe('a task whose pane waits on its own background command', () => {
  const seen = (minutes: number): QuietEvidence => evidence({ background: [{ task: TASK, at: at(minutes) }] })

  it('is neither nudged nor let go while the command is seen, however long its pane paints nothing', () => {
    expect(quietOf(TASK, seen(90), at(90), false).kind).toBe('moving')
    const nudged = evidence({ nudged: [{ task: TASK, at: at(40) }], background: [{ task: TASK, at: at(90) }] })
    expect(quietOf(TASK, nudged, at(90), false).kind).toBe('moving')
  })

  it('is given idleSpan from the last time the command was seen before it is nudged', () => {
    expect(quietOf(TASK, seen(90), at(109), false).kind).toBe('moving')
    expect(quietOf(TASK, seen(90), at(110), false).kind).toBe('nudge')
  })

  it('is let go at its backstop while the command is still seen, so a hung command cannot hold it', () => {
    expect(completionOf(TASK, [], seen(149), at(149))).toEqual({ kind: 'held', reason: 'still-working' })
    expect(completionOf(TASK, [], seen(150), at(150))).toMatchObject({
      kind: 'abandoned', why: 'no-signal-past-backstop',
    })
  })

})

describe('the fold of a background sighting', () => {
  it('folds the last sighting of each task from the log, and drops it when the row goes back to the queue', () => {
    const sighting = (minutes: number): EventDraft => ({
      at: at(minutes), kind: 'task.background_seen', task: TASK, evidence: '1 shell', origin: MACHINE, causedBy: null,
    })
    expect(fold([sighting(30), sighting(31)]).background).toEqual([{ task: TASK, at: at(31) }])
    expect(fold([
      sighting(30),
      { at: at(40), kind: 'task.limit_requeued', task: TASK, pane: paneId('w1:p1'), origin: MACHINE, causedBy: null },
    ]).background).toEqual([])
  })
})
