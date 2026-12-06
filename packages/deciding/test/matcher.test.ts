/**
 * F-01, §6.5 — a killed check and a passing check are not the same event.
 *
 * M4-09 measured the defect on a real daemon: a task blocked on
 * `{ signal: ci, event-kind: process-exited }` became runnable *because* the
 * child was SIGKILLed. `ProcessSource` had always put `code` and `signal` in
 * the payload; `Matcher` had no member that could read either.
 *
 * Every case here is written against the payload `ProcessSource` actually
 * emits, which is why the shapes below carry `ranForMs` and `tail` — a matcher
 * that only worked against a payload trimmed to the interesting fields would
 * prove nothing.
 */

import { describe, expect, it } from 'vitest'

import type { ExternalEvent, Matcher } from '../src/queue.js'
import { matches } from '../src/queue.js'
import { instant, sourceId } from '../src/primitives.js'

const CI = sourceId('ci')

/** What `ProcessSource` emits on `close`, field for field. */
const exited = (code: number | null, signal: string | null): ExternalEvent => ({
  source: CI,
  at: instant(1_756_000_000_000),
  kind: 'process-exited',
  payload: {
    command: 'pnpm',
    args: ['test'],
    code,
    signal,
    ranForMs: 41_200,
    tail: 'Tests  2004 passed (2004)\n',
  },
})

const PASSED = exited(0, null)
const FAILED = exited(1, null)
const KILLED = exited(null, 'SIGKILL')

const kindIs = (is: string): Matcher => ({ kind: 'event-kind', is })
const codeIs = (equals: number | null): Matcher => ({ kind: 'field', field: 'code', equals })

describe('the defect M4-09 found', () => {
  /**
   * The regression, stated as the shipped matcher and the three outcomes it
   * cannot tell apart. Reverting F-01 does not fail this — it is the *before*
   * picture, and it is here so the next reader can see what was true.
   */
  it('event-kind alone cannot tell a kill from a pass', () => {
    const shipped = kindIs('process-exited')
    expect(matches(shipped, PASSED)).toBe(true)
    expect(matches(shipped, KILLED)).toBe(true)
    expect(matches(shipped, FAILED)).toBe(true)
  })

  it('the same precondition, written with `all`, admits only the pass', () => {
    const guarded: Matcher = { kind: 'all', of: [kindIs('process-exited'), codeIs(0)] }

    expect(matches(guarded, PASSED)).toBe(true)
    expect(matches(guarded, KILLED)).toBe(false)
    expect(matches(guarded, FAILED)).toBe(false)
  })

  /**
   * A killed child reports `code: null`, and `null` is a value rather than an
   * absence. So a matcher looking for `code: 0` has to miss it on the value
   * and not on the lookup, which is what separates this from `field` being
   * absent entirely.
   */
  it('a killed child reports code null, which is a value and not a gap', () => {
    expect(matches(codeIs(null), KILLED)).toBe(true)
    expect(matches(codeIs(0), KILLED)).toBe(false)
  })
})

describe('field', () => {
  it('reads a string field', () => {
    expect(matches({ kind: 'field', field: 'signal', equals: 'SIGKILL' }, KILLED)).toBe(true)
    expect(matches({ kind: 'field', field: 'signal', equals: 'SIGKILL' }, PASSED)).toBe(false)
  })

  it('misses a field the payload does not carry, and does not throw', () => {
    expect(matches({ kind: 'field', field: 'nope', equals: 1 }, PASSED)).toBe(false)
  })

  /** A payload that is not an object holds no fields. Sources are free to emit one. */
  it('misses on a payload that is not an object', () => {
    const scalar: ExternalEvent = { ...PASSED, payload: 'done' }
    const list: ExternalEvent = { ...PASSED, payload: [1, 2] }

    expect(matches(codeIs(0), scalar)).toBe(false)
    expect(matches(codeIs(0), list)).toBe(false)
  })

  /**
   * A matcher arrives parsed from a config file or a control file, so its
   * `equals` is a fresh object on every read. `===` would never hold and the
   * miss would look like a policy decision.
   */
  it('compares structurally, because a parsed matcher is never the same reference', () => {
    const e: ExternalEvent = { ...PASSED, payload: { meta: { tags: ['a', 'b'], n: 2 } } }

    expect(
      matches({ kind: 'field', field: 'meta', equals: { tags: ['a', 'b'], n: 2 } }, e),
    ).toBe(true)
    expect(
      matches({ kind: 'field', field: 'meta', equals: { n: 2, tags: ['a', 'b'] } }, e),
    ).toBe(true)
    expect(
      matches({ kind: 'field', field: 'meta', equals: { tags: ['b', 'a'], n: 2 } }, e),
    ).toBe(false)
    expect(matches({ kind: 'field', field: 'meta', equals: { tags: ['a', 'b'] } }, e)).toBe(
      false,
    )
  })
})

describe('all', () => {
  it('nests', () => {
    const m: Matcher = {
      kind: 'all',
      of: [kindIs('process-exited'), { kind: 'all', of: [codeIs(0), { kind: 'any' }] }],
    }
    expect(matches(m, PASSED)).toBe(true)
    expect(matches(m, FAILED)).toBe(false)
  })

  /** An empty conjunction is true. `Precondition.always` is how *no condition* is said. */
  it('is true when it names nothing, the way an empty conjunction is', () => {
    expect(matches({ kind: 'all', of: [] }, KILLED)).toBe(true)
  })

  it('fails on the first member that does not hold', () => {
    expect(matches({ kind: 'all', of: [kindIs('process-failed'), codeIs(0)] }, PASSED)).toBe(
      false,
    )
  })
})
