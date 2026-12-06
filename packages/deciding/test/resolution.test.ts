/**
 * F-04, §7 row 32 and §13.1 — the ambiguity reaches the recap.
 *
 * §13.1 says of `resolveAgent`: *"it always wakes one, and it always records
 * the ambiguity."* The first half held from M1. The second had no producer at
 * all — M4-08 measured a real run resolving two panes claiming one name,
 * correctly, silently, and calls it the one claim M4-15 could not meet:
 *
 * > *"`alsoNamed` is dropped on the floor. `supervise` treats `one` and
 * > `ambiguous` identically and no member of the `Event` union carries a
 * > `Resolution`, so the recap cannot say two panes answer to this name."*
 *
 * Three things had to be true for that sentence to stop being true: an event
 * that carries it, a `reduce` arm that keeps it, and a recap field that says
 * it. All three are asserted below, in that order.
 */

import { describe, expect, it } from 'vitest'

import type { AgentRecord, TerminalId } from '../src/agent.js'
import { resolveAgent, terminalId } from '../src/agent.js'
import type { Event, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import { recapDataFor } from '../src/recap.js'
import {
  agentName,
  costPerPoint,
  eventId,
  instant,
  mins,
  percent,
  zone,
} from '../src/primitives.js'

const NAME = agentName('the-assistant')
const AT = instant(1_787_461_650_000)

const term = (millis: number): TerminalId => terminalId(`term_${(millis * 1000).toString(16)}`)

const NEWER = term(1_787_461_600_000)
const OLDER = term(1_787_400_000_000)

const agent = (t: TerminalId): AgentRecord => ({ name: NAME, terminalId: t, state: 'idle' })

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_500_000_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

/** Every event in the log carries an id. `replay` reads it; `reduce` does not mint one. */
const resolvedAt = (name = NAME, at = AT, id = 'e1'): Event => ({
  id: eventId(id),
  at,
  kind: 'agent.resolved',
  name,
  chose: { name, terminalId: NEWER, createdAt: instant(1_787_461_600_000) },
  alsoNamed: [{ name, terminalId: OLDER, createdAt: instant(1_787_400_000_000) }],
})

const run = (events: readonly Event[]): RunState => replay(events, EMPTY_RUN_STATE(SEED))

describe('resolveAgent still ranks the newest live pane first', () => {
  it('answers ambiguous and carries the loser', () => {
    const r = resolveAgent(NAME, [agent(OLDER), agent(NEWER)])

    expect(r.kind).toBe('ambiguous')
    if (r.kind !== 'ambiguous') throw new Error('unreachable')
    expect(r.ref.terminalId).toBe(NEWER)
    expect(r.alsoNamed.map((a) => a.terminalId)).toEqual([OLDER])
  })
})

describe('the event that carries it', () => {
  const resolved = resolvedAt()

  it('lands on RunState, where the recap can find it', () => {
    const state = run([resolved])

    expect(state.ambiguities).toHaveLength(1)
    expect(state.ambiguities[0]?.name).toBe(NAME)
    expect(state.ambiguities[0]?.alsoNamed.map((a) => a.terminalId)).toEqual([OLDER])
  })

  /**
   * A name resolved twice in one night is one fact about that name, not two.
   * Accumulating every tick's resolution would put the same line in the recap
   * a hundred times and bury the second name that was genuinely ambiguous.
   */
  it('keeps the latest reading per name rather than every reading', () => {
    const later = resolvedAt(NAME, instant(1_787_470_000_000), 'e2')
    const state = run([resolved, later])

    expect(state.ambiguities).toHaveLength(1)
    expect(state.ambiguities[0]?.at).toBe(instant(1_787_470_000_000))
  })

  it('keeps a second name beside the first', () => {
    const other = agentName('someone-else')
    const second = resolvedAt(other, instant(1_787_470_000_000), 'e2')
    const state = run([resolved, second])

    expect(state.ambiguities.map((a) => a.name)).toEqual([NAME, other])
  })

  /** §9 — every transition is caused by an event, so replay reconstructs it. */
  it('survives a replay, because it is in the log and not in memory', () => {
    const first = run([resolved])
    const second = replay([...first.recent], EMPTY_RUN_STATE(SEED))

    expect(second.ambiguities).toEqual(first.ambiguities)
  })
})

describe('the recap can finally say it', () => {
  it('carries the name, the pane it took, and the pane it did not', () => {
    const state = run([resolvedAt()])

    const recap = recapDataFor(state)

    expect(recap.ambiguities).toHaveLength(1)
    expect(recap.ambiguities[0]?.name).toBe(NAME)
    expect(recap.ambiguities[0]?.chose).toBe(NAME)
    expect(recap.ambiguities[0]?.alsoNamed).toEqual([NAME])
  })

  it('is empty on a night where every name answered to one pane', () => {
    expect(recapDataFor(run([])).ambiguities).toEqual([])
  })
})
