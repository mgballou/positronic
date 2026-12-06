/**
 * F-52, read back from the night of 18 September — **the counter was never the
 * problem.**
 *
 * Six `build-recap` asks went into a pane that was mid-turn, every one of them
 * refused, and the run kept asking. Against `RESEND_CAP = 3` that reads as a
 * count being reset, written to a `RunState` copy that is then discarded, or an
 * ask row recreated every tick. It is none of the three. `recordAsk` counts
 * every attempt and the count survives replay, which the first case here
 * asserts through `replay` rather than by building `asked` by hand — and it is
 * the only reason the sixth ask could happen at all, because
 * `recapAskIsUndelivered` is `asks > 0 && landed === 0` and a reset count would
 * have silenced the re-ask on the second tick rather than the fourth.
 *
 * What is actually true is that `decide`'s reporting arm re-asks `build-recap`
 * without consulting `askAgain`. That is deliberate and is bounded by
 * `recapWait` instead, and the run log is the argument for it: on 18 September
 * the receipt arrived 25 seconds after the sixth ask, and `recap.published`
 * carried a real artifact url. The three nights after it took 10, 10 and 14
 * asks and each ended the same way. A cap of three would have lost four
 * recaps.
 *
 * So this file pins the two halves against each other in one place. They are
 * each tested already — `undelivered-held.test.ts` has the cap,
 * `recap-never-gives-up.test.ts` has the exemption — and reading either alone
 * makes the other look like a defect. That reading cost a dispatch.
 *
 * **There is a third half now, and it belongs here for the same reason.** None
 * of the nine cases below changed when it landed, because it is not about
 * whether a question is put again: past `HELPER_AFTER_REFUSALS` refusals the
 * same question is put *somewhere else*, and that decision is `deliverToFor`
 * at the delivery site rather than `askAgain` in the arm. So the counter above
 * now has two readers that consult it and one that does not, and the last
 * describe block holds the recap's exemption and the reroute together — they
 * want the same thing and a reader who meets one alone will read the other as
 * a bug, which is the mistake this whole file exists to stop.
 */

import { describe, expect, it } from 'vitest'

import type { Event, Instant, PromptKind, RunSeed, RunState } from '../src/index.js'
import {
  EMPTY_RUN_STATE,
  HELPER_AFTER_REFUSALS,
  RESEND_CAP,
  agentName,
  costPerPoint,
  decide,
  deliverToFor,
  instant,
  laneId,
  mins,
  percent,
  replay,
  runId,
  zone,
} from '../src/index.js'

const NOW = instant(Date.UTC(2026, 8, 18, 6, 55, 0))
const THE_ASSISTANT = agentName('atlas')
const RECAP_WAIT = mins(10)
const tick = (n: number): Instant => instant(NOW + mins(n))

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: instant(NOW + mins(120)),
  concurrency: 1,
  idleSpan: mins(20),
  recapWait: RECAP_WAIT,
  refill: false,
}

const run = (over: Partial<RunState>): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-18-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  ...over,
})

/** The pane is alive and mid-turn, so the send is refused rather than lost. */
const busy = (at: Instant, prompt: PromptKind): Event =>
  ({
    at,
    kind: 'prompt.undelivered',
    prompt,
    to: THE_ASSISTANT,
    why: `${THE_ASSISTANT} was mid-turn`,
    origin: { kind: 'machine' },
  }) as never

const refusedSix = (prompt: PromptKind): readonly Event[] =>
  Array.from({ length: 6 }, (_, i) => busy(tick(i), prompt))

const prompts = (state: RunState, now: Instant): readonly PromptKind[] =>
  decide(state, now).commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

const reporting = run({
  phase: 'reporting',
  recap: { kind: 'midnight', at: NOW, delivered: false, answered: false },
})

/* ------------------------------------ one: the count, and where it is not -- */

describe('six build-recap asks a mid-turn pane refused', () => {
  const state = replay(refusedSix('build-recap'), reporting)

  /**
   * The whole of the 18 September reading, as one assertion. Six attempts, six
   * counted, nothing forgotten in between.
   */
  it('are all six counted, so nothing reset the row', () => {
    expect(state.asked['build-recap']).toEqual({ since: NOW, asks: 6, landed: 0 })
  })

  it('leave the count intact across replay, so no discarded copy holds it', () => {
    const again = replay(refusedSix('build-recap'), reporting)
    expect(again.asked['build-recap']?.asks).toBe(6)
  })

  /**
   * `since` is the first ask. A row recreated each tick would carry the last
   * one, which is how the third hypothesis would have shown itself.
   */
  it('keep the first ask as the row is since, so nothing recreated it', () => {
    expect(state.asked['build-recap']?.since).toBe(NOW)
  })

  /** And the ask still goes out, which is the exemption rather than the bug. */
  it('are followed by a seventh, because the reporting arm does not read the cap', () => {
    expect(prompts(state, tick(6))).toContain('build-recap')
  })
})

/* ------------------------------------- two: the same six, for a capped kind -- */

describe('the same six asks for a kind the cap governs', () => {
  const state = replay(refusedSix('queue-empty'), run({ phase: 'feed-queue', queue: [] }))

  it('are counted the same way', () => {
    expect(state.asked['queue-empty']?.asks).toBe(6)
  })

  /**
   * Which is the point: one count, two readers, and only one of them consults
   * it. The cap is not broken for anything that asks it.
   */
  it('stop being put, because feed-queue asks askAgain and it says no', () => {
    expect(prompts(state, tick(6))).not.toContain('queue-empty')
  })

  it('would already have stopped at the cap', () => {
    const capped = replay(
      Array.from({ length: RESEND_CAP }, (_, i) => busy(tick(i), 'queue-empty')),
      run({ phase: 'feed-queue', queue: [] }),
    )
    expect(prompts(capped, tick(RESEND_CAP))).not.toContain('queue-empty')
  })
})

/* --------------------------------------- three: what bounds the exemption -- */

describe('the build-recap exemption', () => {
  /**
   * Not unbounded — `recapWait` ends it, and the give-up carries the real
   * attempt count rather than the cap. A night that ends here has a local
   * recap on disk and a log line saying nobody was told.
   */
  it('ends at recapWait rather than at the cap', () => {
    const state = replay(refusedSix('build-recap'), reporting)
    const final = decide(state, instant(NOW + RECAP_WAIT))

    expect(final.phase).toBe('idle')
    expect(final.events).toContainEqual(
      expect.objectContaining({ kind: 'recap.undelivered', attempts: 6 }),
    )
  })

  /**
   * And it is the recap alone. `instruction-uncaptured` goes out beside the
   * first ask and is not re-offered, so nothing else in `Reporting` inherits
   * the exemption by sitting next to it.
   */
  it('does not extend to the other prompt the reporting arm sends', () => {
    const state = replay(refusedSix('instruction-uncaptured'), reporting)
    expect(prompts(state, tick(6))).not.toContain('instruction-uncaptured')
  })
})

/* ---------------------------- four: the exemption and the reroute, at once -- */

/**
 * **They serve the same goal, so they have to compose rather than fight.**
 *
 * The exemption exists so a recap is never silently dropped (commit `06d7809`,
 * on purpose). The reroute exists so a question a busy desk keeps refusing reaches
 * somebody. On 18 September both were needed and only one existed: six asks,
 * six refusals, and a night whose recap had nowhere to go.
 *
 * Asserted on one state so neither can be read alone — the same six refusals
 * that keep the ask coming are the six that send it to a helper.
 */
describe('six refusals of the recap, read by both readers of the count', () => {
  const state = replay(refusedSix('build-recap'), reporting)

  it('still put the question, because the reporting arm does not read the cap', () => {
    expect(prompts(state, tick(6))).toContain('build-recap')
  })

  it('and put it to a helper, because the delivery site does read the count', () => {
    expect(deliverToFor('build-recap', state.asked['build-recap'])).toBe('helper')
  })

  /**
   * The composition, stated as the thing a reader needs: every attempt from
   * the threshold on is both re-offered and rerouted. A capped kind gets one
   * helper attempt; the recap gets one per tick until `recapWait`.
   *
   * **Seconds apart, not minutes.** The three nights after 18 September took
   * 10, 10 and 14 asks, and a first draft of this spaced them a minute each —
   * which walks `now` past `recapWait` and ends the run, so the loop failed at
   * the tenth ask on the bound the case above already pins. The exemption is
   * bounded by the clock and not by the count, and that is the whole reason
   * the count can go this high.
   */
  it('keeps doing both for as long as the exemption lasts', () => {
    const soon = (n: number): Instant => instant(NOW + n * 1_000)
    for (let asks = HELPER_AFTER_REFUSALS; asks <= 14; asks += 1) {
      const at = replay(
        Array.from({ length: asks }, (_, i) => busy(soon(i), 'build-recap')),
        reporting,
      )
      expect(prompts(at, soon(asks))).toContain('build-recap')
      expect(deliverToFor('build-recap', at.asked['build-recap'])).toBe('helper')
    }
  })

  /**
   * And the counter is still one counter. The reroute reads `asked` and writes
   * nothing to it, so the numbers the first describe block pins are the same
   * numbers after the route fires.
   */
  it('leaves the count the reroute read exactly as it found it', () => {
    expect(state.asked['build-recap']).toEqual({ since: NOW, asks: 6, landed: 0 })
  })
})
