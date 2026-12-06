import { describe, expect, it } from 'vitest'

import type { Fault, FaultKind, Recovery } from '../src/fault.js'
import { RECOVERY, nextStep, recoveryFor } from '../src/fault.js'
import { dollars, instant, mins, secs, taskId } from '../src/primitives.js'

const NOW = instant(1_787_475_720_000)

const KINDS: readonly FaultKind[] = [
  'harness-unreachable',
  'workspace-locked',
  'workspace-contended',
  'credentials-locked',
  'append-failed',
  'budget-exceeded',
  'status-line-unparseable',
  'control-malformed',
  'agent-busy',
  'agent-blocked',
  'agent-start-refused',
  'source-dead',
  'sentinel-unreadable',
  'unknown',
]

describe('the recovery table', () => {
  it('covers every fault kind', () => {
    expect(Object.keys(RECOVERY).sort()).toEqual([...KINDS].sort())
  })

  it('escalates a sentinel it could not read, because bytes do not change on a retry', () => {
    expect(RECOVERY['sentinel-unreadable']).toEqual({ kind: 'escalate' })
  })

  it('retries a harness that cannot be reached', () => {
    expect(RECOVERY['harness-unreachable']).toEqual({
      kind: 'retry-then-escalate',
      every: mins(1),
      upTo: 6,
    })
  })

  it('retries a locked workspace quickly', () => {
    expect(RECOVERY['workspace-locked']).toEqual({
      kind: 'retry-then-escalate',
      every: secs(20),
      upTo: 9,
    })
  })

  /**
   * The other half of row 13. A lock nothing this run started can be holding
   * is a competing git, and the wait has to outlast a scheduled commit —
   * the first instance's refresh job held the index 63 seconds on 25 August and
   * the three-minute ceiling still ran out on it, nine backoffs later.
   */
  it('waits half an hour on a lock the run cannot be holding itself', () => {
    expect(RECOVERY['workspace-contended']).toEqual({
      kind: 'retry-then-escalate',
      every: secs(20),
      upTo: 90,
    })
  })

  it('escalates a locked vault rather than retrying a human step', () => {
    expect(RECOVERY['credentials-locked']).toEqual({ kind: 'escalate' })
  })

  it('escalates an exceeded budget, because it is a judgment call', () => {
    expect(RECOVERY['budget-exceeded']).toEqual({ kind: 'escalate' })
  })

  /**
   * A window roll blanks every pane until an agent speaks — forty seconds on 11
   * September — and escalating on sight asked a person about it. A bar that has
   * really changed shape outlasts eight ticks and still reaches a human.
   */
  it('retries a status line that no longer parses before asking a human about the regex', () => {
    expect(RECOVERY['status-line-unparseable']).toEqual({
      kind: 'retry-then-escalate',
      every: secs(15),
      upTo: 8,
    })
  })

  it('escalates an unknown fault immediately, because retrying it learns nothing', () => {
    expect(RECOVERY.unknown).toEqual({ kind: 'escalate' })
  })
})

describe('looking a recovery up', () => {
  it('reads the shipped table by default', () => {
    const f: Fault = { kind: 'append-failed', detail: 'ENOSPC' }
    expect(recoveryFor(f)).toEqual({ kind: 'retry-then-escalate', every: secs(5), upTo: 3 })
  })

  it('reads a table config replaced instead', () => {
    const f: Fault = { kind: 'append-failed', detail: 'ENOSPC' }
    const widened = { ...RECOVERY, 'append-failed': { kind: 'escalate' } as Recovery }
    expect(recoveryFor(f, widened)).toEqual({ kind: 'escalate' })
  })
})

describe('the next step after a fault', () => {
  const RETRYING: Recovery = { kind: 'retry-then-escalate', every: mins(1), upTo: 6 }

  it('escalates at once when the policy says so', () => {
    expect(nextStep({ kind: 'escalate' }, 0, NOW)).toEqual({ kind: 'escalate' })
  })

  it('schedules the first retry one interval out', () => {
    expect(nextStep(RETRYING, 0, NOW)).toEqual({
      kind: 'retry-at',
      at: instant(NOW + mins(1)),
      attempt: 1,
    })
  })

  it('counts the attempt', () => {
    const step = nextStep(RETRYING, 3, NOW)
    expect(step.kind === 'retry-at' ? step.attempt : null).toBe(4)
  })

  it('escalates once the budget is spent', () => {
    expect(nextStep(RETRYING, 6, NOW)).toEqual({ kind: 'escalate' })
  })

  it('escalates past the budget rather than retrying forever', () => {
    expect(nextStep(RETRYING, 99, NOW)).toEqual({ kind: 'escalate' })
  })

  it('ends a bare retry at escalation too', () => {
    expect(nextStep({ kind: 'retry', every: secs(5), upTo: 1 }, 1, NOW)).toEqual({
      kind: 'escalate',
    })
  })
})

describe('a fault carries what a human would need', () => {
  it('names the task that overspent', () => {
    const f: Fault = { kind: 'budget-exceeded', task: taskId('a'), spent: dollars(13.84) }
    expect(f.task).toBe(taskId('a'))
  })

  it('counts the panes that failed to parse', () => {
    const f: Fault = { kind: 'status-line-unparseable', panes: 4 }
    expect(f.panes).toBe(4)
  })

  it('carries a snapshot of a state nothing models', () => {
    const f: Fault = {
      kind: 'unknown',
      detail: 'never seen',
      snapshot: { phase: 'Dispatching' },
    }
    expect(f.snapshot).toEqual({ phase: 'Dispatching' })
  })
})

/**
 * F-02 — the two ways an agent refuses a prompt, and why neither escalates
 * first.
 *
 * M4-02 measured the shape this replaces: a prompt to an agent mid-turn came
 * back `stalled`, §6.1 had no member for it, so it became `unknown` — and
 * `unknown` escalates, **which sends another prompt to the same busy agent.**
 * Nothing looped for ever only because the escalation's own prompt stalled too.
 */
describe('a prompt that would not land', () => {
  const busy: Fault = { kind: 'agent-busy', agent: 'the-assistant', resends: 3 }
  const blocked: Fault = {
    kind: 'agent-blocked',
    agent: 'the-assistant',
    detail: 'trust dialog',
    dialog: 'Do you trust the files in this folder?\n1. Yes, proceed\n2. No, exit',
  }

  it('waits for a busy agent rather than escalating into it', () => {
    const r = recoveryFor(busy)
    expect(r.kind).toBe('retry-then-escalate')
  })

  it('waits for a blocked one too, because a dialog clears when somebody answers', () => {
    const r = recoveryFor(blocked)
    expect(r.kind).toBe('retry-then-escalate')
  })

  /**
   * The regression in one line: before F-02 both of these were `unknown`, and
   * `unknown` escalates on the first tick with no retry. This asserts the
   * difference rather than the new value.
   */
  it('is not what unknown does', () => {
    expect(recoveryFor({ kind: 'unknown', detail: 'stalled', snapshot: null }).kind).toBe(
      'escalate',
    )
    expect(recoveryFor(busy).kind).not.toBe('escalate')
    expect(recoveryFor(blocked).kind).not.toBe('escalate')
  })

  /** A busy agent gets longer than a dialog, because a turn is longer than an answer. */
  it('gives a busy agent a longer budget than a blocked one', () => {
    const b = recoveryFor(busy)
    const d = recoveryFor(blocked)
    if (b.kind !== 'retry-then-escalate' || d.kind !== 'retry-then-escalate') {
      throw new Error('both retry')
    }
    expect(b.every).toBeGreaterThan(d.every)
  })
})
