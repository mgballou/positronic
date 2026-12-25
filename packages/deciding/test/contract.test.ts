/**
 * F-23 — the contract in the first instance's `CLAUDE.md`, checked against the core.
 *
 * A map from generic to specific is only worth having if it is true, and prose
 * about a schema goes stale the first time the schema moves. These assert the
 * facts the map states — the counts, the split, and the names — so a change to
 * the core that makes the map wrong reddens here rather than at 3am.
 */

import { describe, expect, it } from 'vitest'

import { INBOUND_KINDS } from '../src/event.js'
import {
  PROMPTS_NEEDING_AN_ANSWER,
  PROMPTS_SENT_TO_A_TASK,
  PROMPTS_SENT_TO_THE_ASSISTANT,
  PROMPT_KINDS,
  needsAnAnswer,
} from '../src/prompt.js'
import { ConfigV1 } from '../src/config.js'

describe('the numbers the map states', () => {
  /**
   * §5.3 lists eighteen and every one of them is addressed to the assistant.
   * M6 §2's `first-wake` is the nineteenth to her. F-32's `task-brief` is the
   * twentieth and it is addressed to a task agent, which is why the map in the
   * agent repo counts the assistant's at nineteen. The two numbers are both
   * right and they mean different things.
   */
  it('is twenty-two prompts to her, and seven to a task agent', () => {
    // M6 §2 — `first-wake` is the nineteenth she is sent. Decision 66 adds
    // `continue-after-limit`, and it goes to the pane doing the work rather
    // than to her, so the nineteen stayed nineteen. `lane-wake` is the
    // twentieth: the wake for a lane this package has never heard of, which is
    // what stopped the set of lanes being two fixed names. `nothing-fits` is
    // the twenty-first: a run with room and no row that fits in it.
    // `quiet-task` is the fourth to a task agent: the nudge to a pane that has
    // gone quiet inside its backstop, and she is sent nothing new.
    // `status-check` and `approach-change` are the fifth and sixth: supervision's
    // two stages, which the daemon sent before without a kind or a log line.
    // `wrap-up` is the seventh: the one ask a row gets when the run's deadline passes.
    expect(PROMPT_KINDS).toHaveLength(29)
    expect(PROMPTS_SENT_TO_THE_ASSISTANT).toHaveLength(22)
    expect(PROMPTS_SENT_TO_A_TASK).toHaveLength(7)
  })

  it('is thirteen that stop a run until she answers', () => {
    expect(PROMPTS_NEEDING_AN_ANSWER).toHaveLength(13)
  })

  /**
   * The nine the map names by hand. If one of these ever starts needing an
   * answer, the sentence *"the daemon telling you something"* becomes false
   * and this is where that is caught.
   */
  it('names the nine prompts that need no answer', () => {
    const telling = PROMPTS_SENT_TO_THE_ASSISTANT.filter((k) => !needsAnAnswer(k))

    expect([...telling].sort()).toEqual([
      'feed-queue',
      'first-wake',
      'instruction-uncaptured',
      'lane-wake',
      'midnight-wake',
      'noon-wake',
      'nothing-fits',
      'queue-refused',
      'window-exhausted',
    ])
  })

  /**
   * The nineteenth is answered by finishing. Putting it in `answerVia:
   * 'control-file'` would make the daemon wait on a file for work it can
   * already see land as a sentinel, which is §5.2 undone.
   */
  it('leaves the task brief answered by the sentinel', () => {
    expect(needsAnAnswer('task-brief')).toBe(false)
  })

  it('names each inbound shape', () => {
    expect([...INBOUND_KINDS].sort()).toEqual(['control', 'pool-cap-change', 'queue-edit', 'receipt', 'recovery', 'run-until'])
  })
})

describe('the fields the map points at', () => {
  it('names the agent, the repo, the kind of coding agent it runs, its login and what it starts on, which is the whole of what the core knows about her', () => {
    const agent = ConfigV1.shape.agent.shape

    expect(Object.keys(agent).sort()).toEqual([
      'effort',
      'env',
      'kind',
      'model',
      'name',
      'repo',
      'wakeable',
    ])
  })

  it('holds the fragments, the skills map, the preamble and the recap policy under prompts', () => {
    expect(Object.keys(ConfigV1.shape.prompts.def.innerType.shape).sort()).toEqual([
      'fragments',
      'preamble',
      'recap',
      'skills',
    ])
  })

  /**
   * M6 §1's default map is asserted key by key in `skills.test.ts` — every kind
   * the assistant can be sent and no other. The count that stood here replaced
   * an exact assertion (`ANSWERING_SKILL` was one name and was checked as one)
   * with a weaker one, and nineteen entries is a claim nineteen wrong entries
   * also satisfy. Deleted rather than duplicated.
   */
})

describe('what the core is forbidden to know', () => {
  /**
   * §12.5 — *anything named `assistant-*` is not licensed to know about Atlas,
   * and a reference to her inside it is a bug rather than a shortcut.* The map
   * exists because of this rule, so the rule is asserted beside it.
   */
  it('ships no default agent name', () => {
    const parsed = ConfigV1.safeParse({
      version: 1,
      zone: 'UTC',
      lanes: {},
      budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.3 },
    })

    expect(parsed.success).toBe(false)
  })
})
