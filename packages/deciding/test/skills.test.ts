/**
 * F-06, §5.3 — a template that needs an answer and names no skill is a gap.
 *
 * M5 shipped `doctor` reporting *"18 of 18 naming no skill, which is the
 * normal case"*. For a prompt the agent only has to read, that is true. For
 * the thirteen whose `answerVia` is `control-file` it is not: the run is
 * waiting on a file the agent has to write in a shape the daemon will accept,
 * and nothing in the agent repo said what that shape was.
 *
 * M4-13 is what the gap looks like from inside a run. The agent's fix was
 * correct and unreachable, and its own words are the finding:
 *
 * > *"My fix is correct on disk and cannot reach this run."*
 *
 * Editing the file is the obvious repair. The skill is what says the other one.
 */

import { describe, expect, it } from 'vitest'

import type { PromptKind } from '../src/prompt.js'
import {
  PROMPTS_NEEDING_AN_ANSWER,
  PROMPTS_SENT_TO_A_TASK,
  PROMPTS_SENT_TO_THE_ASSISTANT,
  PROMPT_KINDS,
  defaultSkillMap,
  needsAnAnswer,
  promptFor,
} from '../src/prompt.js'

describe('which prompts are waiting on a file', () => {
  it('is derived from the templates, never listed beside them', () => {
    for (const k of PROMPT_KINDS) {
      expect(needsAnAnswer(k)).toBe(promptFor(k).answerVia === 'control-file')
    }
  })

  it('is thirteen of the twenty-one she is sent', () => {
    // M6 §1 — `first-wake` is the nineteenth, and it tells rather than asks.
    // `lane-wake` is the twentieth and tells too: it is the wake for a lane
    // this package has never heard of. `nothing-fits` is the twenty-first, and
    // it tells: the run keeps checking, and a revised row reaches it through
    // the queue rather than through an answer.
    expect(PROMPTS_SENT_TO_THE_ASSISTANT).toHaveLength(21)
    expect(PROMPTS_NEEDING_AN_ANSWER).toHaveLength(13)
  })

  /**
   * The five that need nothing back are the ones where the daemon is telling
   * rather than asking. A wake says the lane is up; `window-exhausted` says it
   * is holding; `feed-queue` says it is picking the next thing;
   * `nothing-fits` says the room holds no row that is left.
   * `instruction-uncaptured` is a note, and M6 §2's `first-wake` says the log
   * is empty. None of them stops a run.
   */
  it('leaves the seven that only tell him something', () => {
    const telling: readonly PromptKind[] = [
      'midnight-wake',
      'noon-wake',
      'window-exhausted',
      'nothing-fits',
      'feed-queue',
      'instruction-uncaptured',
      'first-wake',
    ]
    for (const k of telling) expect(needsAnAnswer(k)).toBe(false)
  })

  /**
   * F-32's `task-brief` is the sixth that wants nothing back, and it is unlike
   * the other five: they are the daemon telling *him* something, and this one
   * is the daemon telling a task agent what to do. It needs no skill because
   * the answer is the work, and `var/dispatch/done/<id>.json` is the receipt.
   */
  it('leaves the task brief unmapped, because the sentinel answers it', () => {
    expect(needsAnAnswer('task-brief')).toBe(false)
    expect(defaultSkillMap()['task-brief']).toBeUndefined()
  })

  it('includes every prompt a fault produces', () => {
    const fromFaults: readonly PromptKind[] = [
      'loop-crashed',
      'loop-stalled',
      'harness-unreachable',
      'credentials-locked',
      'source-failed',
      'agent-blocked',
      'budget-exceeded',
      'recover-unknown-state',
    ]
    for (const k of fromFaults) expect(PROMPTS_NEEDING_AN_ANSWER).toContain(k)
  })
})

describe('every kind the assistant can be sent', () => {
  it('is every kind but the two sent to a task agent', () => {
    expect([...PROMPTS_SENT_TO_THE_ASSISTANT]).toEqual(
      PROMPT_KINDS.filter((k) => !PROMPTS_SENT_TO_A_TASK.includes(k)),
    )
  })

  it('leaves the task brief out, because a task agent gets it', () => {
    expect(PROMPTS_SENT_TO_THE_ASSISTANT).not.toContain('task-brief')
  })
})

describe('the map init offers', () => {
  /** M6 §1 — the map routes at runtime now, so a kind it does not name is a gap. */
  it('names a skill for every kind the assistant can be sent, and for no other', () => {
    expect(Object.keys(defaultSkillMap()).sort()).toEqual(
      [...PROMPTS_SENT_TO_THE_ASSISTANT].sort(),
    )
  })

  it('is one skill per state rather than one skill for all of them', () => {
    const map = defaultSkillMap()
    expect(new Set(Object.values(map)).size).toBe(Object.keys(map).length)
  })

  it('names the eight after what the assistant does', () => {
    const map = defaultSkillMap()

    expect(map['midnight-wake']).toBe('waking-at-midnight')
    expect(map['noon-wake']).toBe('waking-at-noon')
    expect(map['first-wake']).toBe('waking-up-for-the-first-time')
    expect(map['window-exhausted']).toBe('holding-for-the-window')
    expect(map['feed-queue']).toBe('feeding-the-queue')
    expect(map['instruction-uncaptured']).toBe('capturing-an-instruction')
    expect(map['queue-empty']).toBe('refilling-the-queue')
    expect(map['build-recap']).toBe('writing-recaps')
  })

  it('names every other answerable kind after the kind itself', () => {
    const map = defaultSkillMap()
    const named = ['queue-empty', 'build-recap']

    for (const k of PROMPTS_NEEDING_AN_ANSWER) {
      if (named.includes(k)) continue
      expect(map[k], k).toBe(`answering-${k}`)
    }
  })

  /** §12.6 — the core ships a shape and a suggestion, never a value nobody may change. */
  it('is a fresh object, so a caller may edit it without editing the core', () => {
    const a = defaultSkillMap()
    const b = defaultSkillMap()

    expect(a).not.toBe(b)
    expect(a).toEqual(b)
  })
})
