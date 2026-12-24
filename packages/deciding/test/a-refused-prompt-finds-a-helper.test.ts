/**
 * F-52's second half, from the night of 18 September — **waiting for a pane
 * that is talking to him is not persistence, it is a night with no voice.**
 *
 * `the-cap-was-never-reset.test.ts` is the first half: the counter works, and
 * `build-recap` is exempt from it on purpose. What neither half said is what
 * happens when the pane keeps refusing. The answer was *nothing*. From
 * the agent repo's `var/runs/2026-09-18-midnight/log.jsonl`: the standing pane
 * was mid-turn for about six and a half hours because he was talking to it,
 * `build-recap` was put six times over 2 min 24 s and never landed, and
 * `midnight-wake`, `queue-empty`, `feed-queue` and `agent-blocked` all sat
 * `prompt.undelivered`. One message at 00:13 ET drove 181 turns in that pane.
 * Nothing moved until `precondition-expired` landed at 06:47.
 *
 * So a prompt the standing pane has refused `HELPER_AFTER_REFUSALS` times
 * stops waiting and goes to a `<assistant>-helper-<slug>` pane — the same
 * mechanism the twelve mechanical kinds use on their first attempt, reached by
 * a different road rather than a second road built beside it.
 *
 * **The threshold has to be under the cap or it is unreachable.** `askAgain`
 * stops re-offering at `RESEND_CAP = 3`, so a threshold of 3 would name an
 * attempt the run never makes. Two spends the cap's last attempt on somebody
 * who will answer, and the invariant is pinned below rather than left to
 * whoever next edits either number.
 */

import { describe, expect, it } from 'vitest'

import type { PromptKind } from '../src/index.js'
import {
  HELPER_AFTER_REFUSALS,
  PANE_BOUND_PROMPTS,
  PROMPT_KINDS,
  RESEND_CAP,
  deliverToFor,
  promptFor,
} from '../src/index.js'

/** `asks` put, none landed — the shape `recordAsk` leaves after N refusals. */
const refused = (n: number) => ({ asks: n, landed: 0 })

/** The kinds that wait for the pane today and are not bound to it. */
const REROUTED: readonly PromptKind[] = [
  'midnight-wake',
  'noon-wake',
  'lane-wake',
  'build-recap',
  'nothing-fits',
  'feed-queue',
  'queue-empty',
  'queue-refused',
]

describe('the threshold, against the cap it has to fit inside', () => {
  /**
   * The one arithmetic fact the whole feature rests on. At `RESEND_CAP` the
   * route names an attempt `askAgain` never offers, so raising the default to
   * three would ship a dead branch that reads as a working one.
   */
  it('leaves at least one attempt for the helper to have', () => {
    expect(HELPER_AFTER_REFUSALS).toBeLessThan(RESEND_CAP)
  })

  it('is at least one, so nothing routes before the pane has refused', () => {
    expect(HELPER_AFTER_REFUSALS).toBeGreaterThanOrEqual(1)
  })
})

describe('a desk prompt the standing pane keeps refusing', () => {
  it('waits for the pane while the count is under the threshold', () => {
    for (let n = 0; n < HELPER_AFTER_REFUSALS; n += 1) {
      expect(deliverToFor('queue-empty', refused(n))).toBe('waits-for-the-pane')
    }
  })

  it('goes to a helper on the attempt after the threshold', () => {
    expect(deliverToFor('queue-empty', refused(HELPER_AFTER_REFUSALS))).toBe('helper')
  })

  it('never routes on a row that is absent, which is never asked', () => {
    expect(deliverToFor('queue-empty', undefined)).toBe('waits-for-the-pane')
  })

  /**
   * `landed > 0` is *the question is hers now*. A pane that took the prompt and
   * has not answered yet is a run waiting on an answer, not on a delivery, and
   * putting the same question to a helper would be asking twice.
   */
  it('does not route a question that landed, however many attempts it took', () => {
    expect(deliverToFor('queue-empty', { asks: 9, landed: 1 })).toBe('waits-for-the-pane')
  })

  it('routes every desk prompt that is not bound to the pane', () => {
    const routed = PROMPT_KINDS.filter(
      (k) => deliverToFor(k, refused(HELPER_AFTER_REFUSALS)) === 'helper',
    )
    const already = PROMPT_KINDS.filter((k) => promptFor(k).deliverTo === 'helper')
    expect(routed.filter((k) => !already.includes(k))).toEqual(REROUTED)
  })
})

/**
 * The exclusions, which are the part that has to be wrong loudly rather than
 * quietly. A helper reroute that should not have happened answers from nothing
 * and writes the answer down as if it were informed.
 */
describe('the prompts that keep waiting however often they are refused', () => {
  it('names exactly the two whose answer is not on disk', () => {
    expect([...PANE_BOUND_PROMPTS]).toEqual(['first-wake', 'instruction-uncaptured'])
  })

  /**
   * Its skill reads the live session transcript of the standing pane. A helper
   * does not have that session, so it would answer *was anything said that
   * never got written down* from an empty room and record a clean result.
   */
  it('keeps instruction-uncaptured at the desk past any number of refusals', () => {
    for (const n of [HELPER_AFTER_REFUSALS, RESEND_CAP, 6, 84]) {
      expect(deliverToFor('instruction-uncaptured', refused(n))).toBe('waits-for-the-pane')
    }
  })

  /**
   * `first-wake` says *ask, then write what you learn into tracked files*. It
   * is the install interview, and the person is at the standing desk when it
   * fires. A short-lived helper answers one prompt and does nothing else, so
   * routing it there loses the conversation rather than delivering it.
   */
  it('keeps first-wake at the desk past any number of refusals', () => {
    for (const n of [HELPER_AFTER_REFUSALS, RESEND_CAP, 6]) {
      expect(deliverToFor('first-wake', refused(n))).toBe('waits-for-the-pane')
    }
  })
})

describe('what the reroute does not touch', () => {
  /**
   * The twelve mechanical kinds are unchanged, first attempt and every later
   * one. This feature reaches the same door; it does not move it.
   */
  it('leaves every declared helper prompt a helper prompt at zero refusals', () => {
    for (const kind of PROMPT_KINDS) {
      if (promptFor(kind).deliverTo !== 'helper') continue
      expect(deliverToFor(kind, undefined)).toBe('helper')
      expect(deliverToFor(kind, refused(RESEND_CAP))).toBe('helper')
    }
  })

  /**
   * The three task-directed kinds go to the task's own pane and never through
   * `#wake`, so the standing pane's refusal count says nothing about them.
   */
  it('leaves the task-directed prompts alone', () => {
    for (const kind of ['task-brief', 'continue-after-limit', 'sentinel-refused'] as const) {
      expect(deliverToFor(kind, refused(84))).toBe('waits-for-the-pane')
    }
  })

  /**
   * Zero is the off switch, and it exists because this route is the kind of
   * thing that has to be turnable off from a config file at 3am rather than
   * from a release. It must not read as *route on the first attempt*.
   */
  it('routes nothing at all when the threshold is zero', () => {
    for (const kind of REROUTED)
      expect(deliverToFor(kind, refused(84), 0)).toBe('waits-for-the-pane')
  })

  it('takes a threshold a deployment set, rather than only the default', () => {
    expect(deliverToFor('feed-queue', refused(4), 5)).toBe('waits-for-the-pane')
    expect(deliverToFor('feed-queue', refused(5), 5)).toBe('helper')
  })
})

/**
 * The composition the exemption needs. `build-recap` is exempt from
 * `RESEND_CAP` on purpose so a recap is never silently
 * dropped, and the reporting arm re-offers it every tick until `recapWait`.
 * The two serve the same goal and must not fight: past the threshold it keeps
 * being re-offered **and** each re-offer goes to a helper.
 */
describe('the build-recap exemption and the helper route, together', () => {
  it('routes the recap to a helper at the threshold like any other desk prompt', () => {
    expect(deliverToFor('build-recap', refused(HELPER_AFTER_REFUSALS))).toBe('helper')
  })

  /**
   * The exemption is what makes this reachable more than once. A capped kind
   * gets one helper attempt because `askAgain` stops offering; the recap is
   * re-offered past the cap, so every attempt from the threshold on is a
   * helper attempt for as long as `recapWait` allows.
   */
  it('keeps routing it past the cap, which is where the exemption still applies', () => {
    for (const n of [RESEND_CAP, RESEND_CAP + 1, 6, 10, 14]) {
      expect(deliverToFor('build-recap', refused(n))).toBe('helper')
    }
  })
})
