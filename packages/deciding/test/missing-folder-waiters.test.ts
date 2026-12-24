/**
 * **A row behind a `missing-folder` hold.** The folder is not coming by itself, so a row
 * that waits on the held one is not work in hand: somebody is asked, and the run does not
 * go round from phase to phase.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../src/decide.js'
import type { Phase, RunSeed, RunState } from '../src/event.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { clockFace, costPerPoint, dollars, instant, mins, paneId, percent, taskId, zone } from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const NOW = instant(1_787_461_650_000)
const LOST = taskId('lost')

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(NOW + mins(180)),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const row = (id: string, preconditions?: Task['preconditions']): Task => ({
  id: taskId(id), budget: dollars(2), minutes: mins(30), lock: null, brief: 'queue/briefs/x.md',
  ...(preconditions === undefined ? {} : { preconditions }),
})

/** A lane whose `lost` row is held, with one row behind it. */
const behind = (waits: NonNullable<Task['preconditions']>, over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: [{ kind: 'reading', percent: percent(20), resetFace: clockFace('5:00am'), readAt: NOW, source: paneId('w1:p1'), paneState: 'working' }],
  queue: [row('lost'), row('next', waits)],
  heldRows: [{ task: LOST, cwd: '/x', file: '', why: 'missing-folder: /x does not exist' }],
  ...over,
})

const prompts = (state: RunState): readonly string[] =>
  decide(state, NOW).commands.flatMap((command) => (command.kind === 'wake' ? [command.prompt] : []))

describe('a row behind one whose folder is missing', () => {
  it('leaves a refilling lane dispatching, and asks for work', () => {
    let state = behind([{ kind: 'after', tasks: [LOST] }], { refill: true })
    expect(prompts(state)).toContain('queue-empty')

    const phases: Phase[] = []
    for (let tick = 0; tick < 6; tick += 1) {
      const { phase } = decide(state, instant(NOW + tick * 1000))
      phases.push(phase)
      state = { ...state, phase }
    }
    expect(new Set(phases)).toEqual(new Set(['dispatching']))
  })

  it('asks about a row waiting on the held one\'s liveness marker', () => {
    expect(prompts(behind([{ kind: 'file-exists', glob: 'var/liveness/lost.json' }]))).toContain('queue-empty')
  })

  it('keeps a row held for trust through a stall', () => {
    const state = behind([], {
      phase: 'recovering',
      queue: [row('lost')],
      heldRows: [{ task: LOST, cwd: '/x', file: '', why: 'trust-codex: Codex does not trust /x' }],
    })
    expect(decide(state, NOW).phase).toBe('dispatching')
  })
})
