/**
 * Adversarial: `precondition-expired` is a question that needs an answer, and
 * `feedQueue` raises it on every tick its predicate holds. Every other question
 * that arm raises is bounded by `askAgain`; this one is not. On a refilling
 * lane with an idle pool, the run stays in `feed-queue` and the desk is asked
 * the same question every tick for the rest of the night, even after the ask
 * has landed.
 */

import { describe, expect, it } from 'vitest'

import type { Event, Instant, PromptKind, RunSeed, RunState, Task } from '../../src/index.js'
import {
  EMPTY_RUN_STATE,
  absPath,
  agentName,
  costPerPoint,
  decide,
  dollars,
  instant,
  laneId,
  mins,
  percent,
  replay,
  runId,
  sourceId,
  taskId,
  zone,
} from '../../src/index.js'

const NOW = instant(Date.UTC(2026, 8, 24, 3, 0, 0))
const tick = (n: number): Instant => instant(NOW + n * 15_000)

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  // Four hours out: more than REFILL_MARGIN, less than the row's minutes.
  deadline: instant(NOW + mins(240)),
  concurrency: 3,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill: true,
}

/** A render row gated on a liveness marker its writer drops some time tonight. */
const gated: Task = {
  id: taskId('cd-render-after-the-bake'),
  budget: dollars(6),
  minutes: mins(300),
  lock: null,
  brief: 'queue/briefs/cd-render-after-the-bake.md',
  cwd: absPath('/repo'),
  preconditions: [{ kind: 'file-exists', glob: 'var/liveness/cd-bake.json' }],
}

const start: RunState = {
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-24-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  phase: 'feed-queue',
  queue: [gated],
  pools: { claude: { concurrency: 3 } },
}

const sent = (at: Instant, prompt: PromptKind): Event =>
  ({
    at,
    kind: 'prompt.sent',
    prompt,
    to: agentName('atlas'),
    slots: {},
    origin: { kind: 'machine' },
  }) as never

const entered = (at: Instant, from: RunState['phase'], phase: RunState['phase']): Event =>
  ({ at, kind: 'phase.entered', phase, from, origin: { kind: 'machine' } }) as never

/** Fold decide over `n` ticks, landing every wake it asks for. */
function night(n: number): { asks: Record<string, number>; state: RunState } {
  let state = start
  const asks: Record<string, number> = {}
  for (let i = 0; i < n; i += 1) {
    const at = tick(i)
    const d = decide(state, at)
    const events: Event[] = []
    if (d.phase !== state.phase) events.push(entered(at, state.phase, d.phase))
    for (const c of d.commands) {
      if (c.kind !== 'wake') continue
      asks[c.prompt] = (asks[c.prompt] ?? 0) + 1
      events.push(sent(at, c.prompt))
    }
    state = replay(events, state)
  }
  return { asks, state }
}

describe('a row waiting on a marker, with the deadline inside its minutes', () => {
  it('is asked about once, not once a tick (40 ticks = 10 minutes)', () => {
    const { asks, state } = night(40)
    expect(state.phase).toBe('feed-queue')
    expect(asks['precondition-expired'] ?? 0).toBeLessThanOrEqual(1)
  })

  it('is not asked again once the ask has landed', () => {
    const landed = replay([sent(NOW, 'precondition-expired')], start)
    const again = decide(landed, tick(1)).commands.flatMap((c) =>
      c.kind === 'wake' ? [c.prompt] : [],
    )
    expect(again).not.toContain('precondition-expired')
  })

  it('is asked again when the rows waiting on the world change, and not before', () => {
    const second: Task = {
      ...gated,
      id: taskId('cd-render-after-the-lights'),
      preconditions: [{ kind: 'file-exists', glob: 'var/liveness/cd-lights.json' }],
    }
    const two: RunState = { ...start, queue: [gated, second] }
    const appeared = (path: string): Event =>
      ({
        at: tick(1),
        kind: 'source.emitted',
        event: {
          source: sourceId('path'),
          at: tick(1),
          kind: 'file-appeared',
          payload: { path },
        },
        origin: { kind: 'machine' },
      }) as never
    const asks = (state: RunState): readonly PromptKind[] =>
      decide(state, tick(2)).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

    const landed = replay([sent(NOW, 'precondition-expired')], two)
    expect(asks(replay([appeared('var/elsewhere.json')], landed))).not.toContain(
      'precondition-expired',
    )
    expect(asks(replay([appeared('var/liveness/cd-bake.json')], landed))).toContain(
      'precondition-expired',
    )
  })
})
