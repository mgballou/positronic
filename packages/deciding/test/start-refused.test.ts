/**
 * A start refused by a pane that is still coming up retries; one refused for a
 * reason that will not clear does not.
 *
 * The first launchd run, 24 August. `ClaudeCodeHarness` creates a herdr
 * workspace and immediately calls `agent.start` on its root pane; herdr answers
 * `agent_pane_busy` until the shell reaches an interactive prompt. The shipped
 * budget was seven attempts at 400ms — **2.4 seconds** — and a fresh shell on
 * that machine needed three. The same `agent.start` succeeded on the first try
 * after a four second wait.
 *
 * So the daemon lost by about half a second, filed it as `unknown`, and
 * escalated on the first tick with no retry. A human turn spent on a coin flip.
 */

import { describe, expect, it } from 'vitest'

import type { Fault } from '../src/fault.js'
import { RECOVERY, nextStep, reattemptFor, recoveryFor } from '../src/fault.js'
import { instant, secs, taskId } from '../src/primitives.js'

const raced: Fault = {
  kind: 'agent-start-refused',
  agent: 'example-bound-the-admitted-work',
  task: taskId('example-bound-the-admitted-work'),
  attempts: 7,
  detail: 'No pane was available at an interactive prompt for w2H:p1 after 7 attempts.',
}

describe('a start that lost the pane-busy race', () => {
  it('retries rather than escalating', () => {
    expect(recoveryFor(raced).kind).toBe('retry-then-escalate')
  })

  /** The regression, said as what used to happen. */
  it('is not what unknown does', () => {
    expect(recoveryFor({ kind: 'unknown', detail: 'x', snapshot: null }).kind).toBe('escalate')
    expect(recoveryFor(raced).kind).not.toBe('escalate')
  })

  /**
   * Twice the whole shipped budget, so the retry lands clear of the race that
   * caused it rather than inside it.
   *
   * The **total** is no longer `every * upTo` and the assertion says so. A
   * retry is a start now, and a start waits `startupTimeout` — 180 seconds —
   * before it gives up, so the budget this fault really spends is three
   * attempts of up to three minutes rather than three gaps of five seconds.
   * Asserting on the gaps again would pin the wrong number to the wrong
   * quantity, which is how `upTo: 6` came to mean eighteen minutes.
   */
  it('waits longer than the budget it just spent, and tries a bounded number of times', () => {
    const r = recoveryFor(raced)
    if (r.kind !== 'retry-then-escalate') throw new Error('unreachable')

    expect(r.every).toBeGreaterThanOrEqual(secs(5))
    expect(r.upTo).toBeGreaterThanOrEqual(3)
    expect(r.upTo).toBeLessThanOrEqual(3)
  })

  /**
   * **The half that 12 September is about.** Six backoffs changed nothing
   * because nothing was re-attempted between them; a refused start now says
   * which row it refused, and that row is what the retry starts again.
   */
  it('names the start it re-issues', () => {
    expect(reattemptFor(raced)).toEqual({
      kind: 'restart-task',
      task: taskId('example-bound-the-admitted-work'),
    })
  })

  /** A helper desk is not a queue row, so its refusal retries by waiting. */
  it('has nothing to re-issue for a start that is not a task', () => {
    expect(reattemptFor({ ...raced, task: null })).toBeNull()
  })

  /**
   * A `fault.raised` written before the field replays with no `task` at all,
   * and a retry then does what it always did. `reattemptFor` reads it with
   * `?? null` rather than `=== null` for exactly this line.
   */
  it('treats a line written before the field as one with nothing to re-issue', () => {
    const older = { kind: 'agent-start-refused', agent: 'a', attempts: 0, detail: 'x' }

    expect(reattemptFor(older as Fault)).toBeNull()
  })

  /** Every other kind retries the way it always has. */
  it('re-issues nothing for any other fault', () => {
    expect(reattemptFor({ kind: 'workspace-locked', path: '/x/.git/index.lock' })).toBeNull()
    expect(reattemptFor({ kind: 'harness-unreachable', detail: 'x' })).toBeNull()
    expect(reattemptFor({ kind: 'unknown', detail: 'x', snapshot: null })).toBeNull()
  })

  it('still escalates once the retries are spent', () => {
    const r = recoveryFor(raced)
    if (r.kind !== 'retry-then-escalate') throw new Error('unreachable')

    const step = nextStep(r, r.upTo, instant(0))
    expect(step.kind).toBe('escalate')
  })

  it('is in the recovery table like every other kind', () => {
    expect(Object.keys(RECOVERY)).toContain('agent-start-refused')
  })
})
