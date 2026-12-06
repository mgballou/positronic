/**
 * The completion contract, held to the sentences that specified it.
 *
 * **This file exists because two concepts of the same thing lived in two files
 * and nothing checked they agreed.** He specified `expected` on 25 August as
 * *"what is in the queue at the beginning of the noon run"*. F-54 built it from
 * `state.started` instead, on the reasonable-sounding argument that a task
 * nothing claimed is queue business rather than a missing result. The two
 * differ in exactly one case — a queued task that never starts — and in that
 * case the run reported *9 of 9 wrote a sentinel* with three tasks that had
 * never run.
 *
 * A comment saying "keep these in step" is what failed. Each sentence he gave
 * is quoted below and asserted against the code, so the next well-argued drift
 * fails here rather than in a recap six weeks later. Same shape as
 * `test_seam.py` in the agent repo, and for the same reason.
 */

import { describe, expect, it } from 'vitest'

import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunState } from '../src/event.js'
import { decide } from '../src/decide.js'
import { isClean, missingLine, recapFactsFor } from '../src/recap.js'
import {
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'
import type { TaskId } from '../src/primitives.js'

const NOW = instant(1_787_700_000_000)

const seeded = (refill: boolean): RunState =>
  EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_900_000_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill,
    recapWait: mins(10),
  })

const task = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(2),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
})

const landed = (id: string) => ({ task: taskId(id), outcome: 'done', next: null, seenAt: NOW })

const names = (ts: readonly TaskId[]): string[] => ts.map(String)

/** Owed two, one of them started and finished, the other never touched. */
const oneNeverRan = (refill = false): RunState => ({
  ...seeded(refill),
  owed: [taskId('a'), taskId('b')],
  queue: [task('b')],
  started: [taskId('a')],
  sentinels: [landed('a')] as never,
})

const bothFinished = (refill = false): RunState => ({
  ...seeded(refill),
  owed: [taskId('a')],
  queue: [],
  started: [taskId('a')],
  sentinels: [landed('a')] as never,
})

describe('"what is in the queue at the beginning of the noon run"', () => {
  it('is what expected means, so a queued task that never started is expected', () => {
    expect(names(recapFactsFor(oneNeverRan()).expected).sort()).toEqual(['a', 'b'])
  })

  it('is not what started, which was the drift', () => {
    expect(names(recapFactsFor(oneNeverRan()).expected)).not.toEqual(['a'])
  })
})

describe('"when expectedNames.every(presentNames) is true, the run is finished"', () => {
  it('is complete once every owed name has settled', () => {
    const facts = recapFactsFor(bothFinished())
    expect(facts.complete).toBe(true)
    expect(isClean(facts)).toBe(true)
  })

  /**
   * The one thing his shape does not answer, and the brief's own answer to it:
   * a task that never writes a sentinel would leave `every()` false for ever.
   */
  it('counts a name the run itself dropped, so a bad night still ends', () => {
    const facts = recapFactsFor({
      ...seeded(false),
      owed: [taskId('a')],
      started: [taskId('a')],
      abandoned: [{ task: taskId('a'), why: 'pane-closed', at: NOW }] as never,
    })
    expect(facts.complete).toBe(true)
    expect(isClean(facts)).toBe(false)
  })

  it('does not count a name that never ran, because that is not finishing', () => {
    const facts = recapFactsFor(oneNeverRan())
    expect(names(facts.unstarted)).toEqual(['b'])
    expect(facts.complete).toBe(false)
    expect(isClean(facts)).toBe(false)
  })
})

describe('a run that never ran some of its queue says so', () => {
  it('names each unstarted task in the missing slot', () => {
    const line = missingLine(recapFactsFor(oneNeverRan()))
    expect(line).toContain('never started at all')
    expect(line).toContain('b')
    expect(line).toContain('not a clean run')
  })

  it('does not call it clean, which is the sentence that was wrong', () => {
    expect(missingLine(recapFactsFor(oneNeverRan()))).not.toContain('This was a clean run')
  })

  /**
   * The 26 September stack review: a Codex row held at claim never starts, so
   * it reached the recap as *never started*, blamed on room, time or a
   * precondition. The hold is the reason, and the recap names it.
   */
  it('names a row held at claim, and why it was held', () => {
    const line = missingLine(
      recapFactsFor({
        ...oneNeverRan(),
        heldRows: [
          {
            task: taskId('b'),
            cwd: '/work/b',
            file: '/home/.codex/config.toml',
            why: '/home/.codex/config.toml does not trust /work/b',
          },
        ],
      }),
    )
    expect(line).toContain('held')
    expect(line).toContain('/home/.codex/config.toml does not trust /work/b')
  })

  it('names a row held for disk by the disk, not by directory trust', () => {
    const line = missingLine(
      recapFactsFor({
        ...oneNeverRan(),
        heldRows: [{ task: taskId('b'), cwd: '/work/b', file: '/work/b', why: 'disk-low' }],
      }),
    )
    expect(line).toContain('free disk space was under the floor')
    expect(line).toContain('b — disk-low')
    expect(line).not.toContain('does not trust')
  })

  it('names a row held for an overlapping path by that hold, not by disk or directory trust', () => {
    const line = missingLine(
      recapFactsFor({
        ...oneNeverRan(),
        heldRows: [{ task: taskId('b'), cwd: '/work/b', file: 'pull request #7', why: 'paths-overlap: pull request #7 is open on the same path' }],
      }),
    )
    expect(line).toContain('list the paths they write')
    expect(line).toContain('b — paths-overlap: pull request #7 is open on the same path')
    expect(line).not.toContain('does not trust')
    expect(line).not.toContain('free disk space')
  })

  it('still calls a genuinely clean run clean', () => {
    expect(missingLine(recapFactsFor(bothFinished()))).toContain('This was a clean run')
  })
})

describe('"a wake when the noon run is definitively finished"', () => {
  const settling = (state: RunState) => decide({ ...state, phase: 'settling' }, NOW)

  it('reports the moment every owed name has settled, on a lane with no refill', () => {
    expect(settling(bothFinished()).phase).toBe('reporting')
  })

  it('does not report while a queued task has never run', () => {
    expect(settling(oneNeverRan()).phase).not.toBe('reporting')
  })

  /** F-49 — *"we should not be writing a recap at 130 in the morning."* */
  it('leaves a refilling lane alone, whatever its sentinels say', () => {
    expect(settling(bothFinished(true)).phase).not.toBe('reporting')
  })

  /** A task still in `running` is still a run in progress, refill or not. */
  it('waits while something is still running', () => {
    const state: RunState = {
      ...bothFinished(),
      running: [{ task: task('c'), pane: paneId('w1:p1'), since: NOW }] as never,
    }
    expect(settling(state).phase).toBe('settling')
  })
})
