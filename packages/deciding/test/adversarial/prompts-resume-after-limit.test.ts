/**
 * Adversarial: `lostToTheLimit` (decide.ts) counts as *lost to the limit*
 * every task in `started` that is neither running nor has a sentinel.
 * `started` only grows, and `task.abandoned` removes a task from `running`
 * without writing a sentinel. So a task the run abandoned hours earlier reads
 * as lost to the limit, and the first time the window fills and rolls, the
 * desk is asked `resume-after-limit` — a question that needs an answer — about
 * work nobody lost to any limit.
 */

import { describe, expect, it } from 'vitest'

import type { PromptKind, RunSeed, RunState, Task } from '../../src/index.js'
import {
  EMPTY_RUN_STATE,
  costPerPoint,
  decide,
  dollars,
  instant,
  laneId,
  mins,
  percent,
  runId,
  taskId,
  zone,
} from '../../src/index.js'

const NOW = instant(Date.UTC(2026, 8, 24, 5, 0, 0))

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: instant(NOW + mins(180)),
  concurrency: 3,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill: false,
}

const RIG = taskId('cd-moba-camera-rig')
const NEXT = taskId('cd-moba-lighting')

const rig: Task = {
  id: RIG,
  budget: dollars(14),
  minutes: mins(75),
  lock: null,
  brief: 'queue/briefs/cd-moba-camera-rig.md',
}
const next: Task = {
  id: NEXT,
  budget: dollars(6),
  minutes: mins(45),
  lock: null,
  brief: 'queue/briefs/cd-moba-lighting.md',
}

/** The rig was abandoned at 01:10; the window then filled and the hold ran out. */
const held: RunState = {
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-24-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  phase: 'holding',
  queue: [rig, next],
  started: [RIG],
  running: [],
  abandoned: [{ task: RIG, why: 'no-signal-past-backstop', at: instant(NOW - mins(230)) }],
  holdUntil: instant(NOW - 1000),
}

const prompts = (state: RunState): readonly PromptKind[] =>
  decide(state, NOW).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

describe('the hold ends, and one task was abandoned before it', () => {
  it('does not tell the desk that the abandoned task was lost to the limit', () => {
    expect(prompts(held)).not.toContain('resume-after-limit')
  })
})
