import { describe, expect, it } from 'vitest'

import { PATHS_NEWLINE, PATHS_NO_DIRECTORY, PATHS_UNSUPPORTED_GLOB, decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState } from '../src/event.js'
import { absPath, costPerPoint, dollars, instant, mins, percent, taskId, zone } from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import { missingLine, recapFactsFor } from '../src/recap.js'

const NOW = instant(1_787_461_650_000)
const DEADLINE = instant(1_787_486_400_000)

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: DEADLINE,
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

describe('decide path holds', () => {
  it('a row with paths but no cwd ends on reporting rather than holding the run open in armed', () => {
    const noCwdTask: Task = {
      id: taskId('no-cwd-task'),
      budget: dollars(10),
      minutes: mins(30),
      lock: null,
      paths: ['src/a.ts'],
      brief: 'queue/briefs/no-cwd.md',
    }

    const state: RunState = {
      ...EMPTY_RUN_STATE(SEED),
      phase: 'armed',
      queue: [noCwdTask],
      owed: [noCwdTask.id],
      heldRows: [{
        task: noCwdTask.id,
        cwd: '',
        file: '',
        why: `${PATHS_NO_DIRECTORY}: the row lists paths but names no cwd`,
      }],
    }

    // A row with paths but no cwd cannot lift on its own, so it does not keep
    // the run open in armed waiting to start; it ends on reporting as a visible block.
    const decided = decide(state, NOW)
    expect(decided.phase).toBe('reporting')

    const facts = recapFactsFor(state)
    expect(facts.held).toEqual([{
      task: noCwdTask.id,
      why: `${PATHS_NO_DIRECTORY}: the row lists paths but names no cwd`,
    }])
    const line = missingLine(facts)
    expect(line).toContain(`no-cwd-task — ${PATHS_NO_DIRECTORY}: the row lists paths but names no cwd`)
  })

  it('a row held for path overlap still holds a non-refilling run open in armed until the PR lands', () => {
    const overlapTask: Task = {
      id: taskId('overlap-task'),
      budget: dollars(10),
      minutes: mins(30),
      lock: null,
      cwd: absPath('/work/repo'),
      paths: ['src/a.ts'],
      brief: 'queue/briefs/overlap.md',
    }

    const state: RunState = {
      ...EMPTY_RUN_STATE(SEED),
      phase: 'armed',
      queue: [overlapTask],
      owed: [overlapTask.id],
      heldRows: [{
        task: overlapTask.id,
        cwd: '/work/repo',
        file: 'pull request #12',
        why: 'paths-overlap: pull request #12 is open on the same path',
      }],
    }

    // A pull request merge lifts this hold, so the run waits in armed while the row can still finish.
    const decided = decide(state, NOW)
    expect(decided.phase).toBe('armed')
  })
})

describe('decide path holds on feed-queue', () => {
  // None of these lifts by waiting: the queue row has to change, so the run ends and reports the row.
  const permanent = [
    ['no cwd', PATHS_NO_DIRECTORY, 'the row lists paths but names no cwd'],
    ['a newline in a path', PATHS_NEWLINE, 'paths must be single-line repo-relative paths'],
    ['a brace glob', PATHS_UNSUPPORTED_GLOB, 'brace globs are unsupported; use literal repo-relative paths'],
  ] as const

  it.each(permanent)('reports a row held for %s instead of waiting for it to become startable', (_name, reason, detail) => {
    const heldTask: Task = {
      id: taskId('permanent-hold-feed-queue-task'),
      budget: dollars(10),
      minutes: mins(30),
      lock: null,
      paths: ['src/a.ts'],
      brief: 'queue/briefs/permanent-hold.md',
    }
    const state: RunState = {
      ...EMPTY_RUN_STATE(SEED),
      phase: 'feed-queue',
      queue: [heldTask],
      owed: [heldTask.id],
      heldRows: [{ task: heldTask.id, cwd: '', file: '', why: `${reason}: ${detail}` }],
    }

    expect(decide(state, NOW).phase).toBe('reporting')
    expect(missingLine(recapFactsFor(state))).toContain(`permanent-hold-feed-queue-task — ${reason}: ${detail}`)
  })

  it('keeps a run open for a path hold that waiting can lift', () => {
    const heldTask: Task = {
      id: taskId('overlap-feed-queue-task'),
      budget: dollars(10),
      minutes: mins(30),
      lock: null,
      cwd: absPath('/work/repo'),
      paths: ['src/a.ts'],
      brief: 'queue/briefs/overlap.md',
    }
    const state: RunState = {
      ...EMPTY_RUN_STATE(SEED),
      phase: 'feed-queue',
      queue: [heldTask],
      owed: [heldTask.id],
      heldRows: [{ task: heldTask.id, cwd: '/work/repo', file: 'pull request #9', why: 'paths-overlap: pull request #9 is open on the same path' }],
    }

    expect(decide(state, NOW).phase).toBe('feed-queue')
  })
})
